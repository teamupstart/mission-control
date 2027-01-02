import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { APIResponse, Locator, Page, TestInfo } from "@playwright/test";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import type { ResidentLaunchResult, ResidentProfile } from "../../src/shared/residents.ts";
import type { Session } from "../../src/shared/types.ts";
import { parseWrittenReply, requestLine } from "../../src/shared/voice-direct-answers.ts";
import { announcementKey, type SpeakerSummary } from "../../src/shared/voice-announcements.ts";
import { SPEAKER_FADE_MS, SPEAKER_HOLD_MS } from "../../src/shared/voice-speech.ts";
import type { VoiceState } from "../../src/shared/voice.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { attachTrail, createTrail } from "../fixtures/failure-trail.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { startDevDashboard } from "../fixtures/dev-dashboard.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test as base } from "../fixtures/test.ts";
import { pausePlaybackClock, runningAgent } from "../fixtures/voice-cards.ts";
import { beSpeaker, beVoiceShortcut, enableVoice, startModelServer, voiceToken, type ModelServer } from "../fixtures/voice.ts";
import { downloadSpeakerVoices, openSpokenRepliesSection, openVoiceTab } from "../fixtures/voice-settings.ts";
import { openFeatureFlagsAdvanced, setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";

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

// These tests cover announcements and direct answers on their own. Voice replies in the inbox is on
// by default and adds "More is in your inbox." to a line that does not carry the whole reply, so
// every test here switches it off; `voice-inbox-replies*.spec.ts` cover Replies.
test.beforeEach(async ({ daemon }) => { await setFeatureFlag(daemon.baseURL, "voice-inbox-replies", false); });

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
    await openSpokenRepliesSection(page, "Announcements", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    const inbox = replies.getByRole("group", { name: "New inbox items" });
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
    await openSpokenRepliesSection(other, "Announcements", daemon.baseURL);
    const otherReports = other.getByRole("group", { name: "New inbox items" }).getByRole("checkbox", { name: "Announce reports" });
    await reports.uncheck();
    await expect(otherReports).not.toBeChecked();
    const saved = async () => (await api<{ config: { spokenReplies: unknown } }>(daemon, "/api/voice/config")).config.spokenReplies;
    await expect.poll(saved).toEqual({ workStarted: false, completionAcknowledgment: false, directAnswers: true, scope: "addressed", intent: "questions", inboxQuestions: true, reports: false, privateAnnouncements: false, sayCallSign: false, speakerOverlay: true, liveCaptions: false, muteDuringCalls: true, holdDuringCalls: true, replyFiling: "unspoken", replyScope: "voice", replyRetentionDays: 7, answerLength: "brief" });
    await otherReports.check();
    await expect(reports).toBeChecked();
    await other.close();

    // The speaker voices are the downloaded Mission Control voices; nothing else is substituted.
    await openSpokenRepliesSection(page, "Playback");
    await replies.getByRole("button", { name: /^Download/ }).click();
    await openSpokenRepliesSection(page, "Announcements");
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
    // Another client refreshes the speaker while this window's mute is being rejected.
    const summaryUrl = `${daemon.baseURL}/api/voice/speakers?session=${encodeURIComponent(steve.id)}`;
    const releaseRefresh = Promise.withResolvers<void>();
    await page.route(summaryUrl, async route => {
      await releaseRefresh.promise;
      await route.continue();
    });
    await page.route("**/api/voice/speakers/mute", async route => {
      await Promise.all([
        page.waitForRequest(summaryUrl),
        api(daemon, "/api/voice/speakers/mute", { sourceKey: identity.sourceKey, muted: false }, "PUT"),
      ]);
      await route.fulfill({ status: 503, json: { error: "Mute failed" } });
    }, { times: 1 });
    const muteError = page.getByRole("menu").getByRole("alert");
    const mute = page.getByRole("menuitemradio", { name: "Mute" });
    try {
      await mute.click();
      await expect(muteError).toHaveText("Mute failed");
      await expect(mute).toBeDisabled();
    } finally {
      releaseRefresh.resolve();
    }
    await expect(mute).toBeEnabled();
    await page.unroute(summaryUrl);
    await expect(mute).not.toBeChecked();
    await expect(muteError).toHaveText("Mute failed");
    await capture(page.getByRole("menu", { name: "Spoken announcements" }), "mute-error");
    // Let the daemon's mute broadcast refresh the speaker before the PUT response arrives.
    const releaseMute = Promise.withResolvers<void>();
    await page.route("**/api/voice/speakers/mute", async route => {
      const response = await route.fetch();
      await releaseMute.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      const [refreshed] = await Promise.all([
        page.waitForResponse(summaryUrl),
        mute.click(),
      ]);
      expect((await refreshed.json()).muted).toBe(true);
      await expect(page.getByRole("menu", { name: "Spoken announcements" })).toBeVisible();
    } finally {
      releaseMute.resolve();
    }
    // A choice closes the menu and the trigger names the new state.
    await expect(page.getByRole("menu", { name: "Spoken announcements" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Spoken announcements: Muted" })).toBeVisible();
    await capture(page.locator("body"), "mute-confirmed");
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
    await openSpokenRepliesSection(page, "Announcements", daemon.baseURL);
    await privately.check();
    await expect.poll(saved).toEqual({ workStarted: false, completionAcknowledgment: false, directAnswers: true, scope: "addressed", intent: "questions", inboxQuestions: true, reports: true, privateAnnouncements: true, sayCallSign: false, speakerOverlay: true, liveCaptions: false, muteDuringCalls: true, holdDuringCalls: true, replyFiling: "unspoken", replyScope: "voice", replyRetentionDays: 7, answerLength: "brief" });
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
  const profile = await api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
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
  await expect(editor).toContainText("Revision 2. Active hours and wake cadence apply on save. Other edits apply");
  await expect.poll(async () => (await api<ResidentProfile[]>(daemon, "/api/residents/profiles"))
    .find(candidate => candidate.id === profile.id)?.settings.identity.voice).toBe(`supertonic-3/${choice}`);
  await page.reload();
  await expect(picker.locator("option:checked")).toHaveText(choice);

  const mute = identity.getByRole("checkbox", { name: "Mute this resident's announcements" });
  await expect(mute).not.toBeChecked();
  await mute.check();
  await expect.poll(async () => (await api<SpeakerSummary>(daemon, `/api/voice/speakers?resident=${encodeURIComponent(profile.id)}`)).muted).toBe(true);
  // The mute applies at once and is not a profile edit: the draft stays clean.
  await expect(editor).toContainText(/Revision 2\. Active hours and wake cadence apply on save\. Other edits apply/);
  await expect(editor).not.toContainText("unsaved changes");
  await capture(identity, "resident-identity");
});

async function launchResidentWithPinnedVoice(daemon: DaemonHandle) {
  const launchVoice = "supertonic-3/M5";
  const profile = await api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
    identity: { name: "Release Captain", voice: launchVoice }, persona: { personaId: "builtin:code-risk-reviewer" },
    workspace: { defaultRepoRoot: daemon.repo },
  } });
  const profilePath = "/api/residents/profiles/" + profile.id;
  const { run } = await api<ResidentLaunchResult>(daemon, profilePath + "/launch", { repoRoot: daemon.repo, requestId: "direct-answer-launch" });
  let sessionId: string | undefined;
  await expect.poll(async () => {
    const sessions = await api<Session[]>(daemon, "/api/sessions");
    sessionId = sessions.find(session => session.task?.id === run.taskId && session.agentSessionId)?.id;
    return sessionId;
  }, { timeout: 60_000 }).toBeTruthy();
  const updated = await api<ResidentProfile>(daemon, profilePath, { expectedRevision: profile.revision, settings: {
    ...profile.settings, identity: { ...profile.settings.identity, voice: "supertonic-3/F2" },
  } }, "PATCH");
  expect(updated.settings.identity.voice).toBe("supertonic-3/F2");
  const sourceKey = "resident:" + profile.id;
  return { launchVoice, sessionId: sessionId!, run, sourceKey };
}

test("a bound resident answers in its launch voice and verifies a second final silently after profile mute", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    await downloadSpeakerVoices(page);
    const { launchVoice, sessionId, run, sourceKey } = await launchResidentWithPinnedVoice(daemon);
    const ask = async (text: string) => {
      const { pendingTurn } = await api<{ pendingTurn: { id: string } }>(daemon, "/api/sessions/" + encodeURIComponent(sessionId) + "/send",
        { text, submit: true, answerAloud: true });
      const delivered = (requestId: string, session: string) => withDaemonDb(daemon, db => db.prepare(`SELECT resident_run_id, answer_policy, reply_kind FROM operator_request_deliveries
        WHERE request_id = ? AND session_id = ? AND final_record_id IS NOT NULL AND staged_at IS NOT NULL`).get(requestId, session));
      await expect.poll(() => delivered(pendingTurn.id, sessionId), { timeout: 30_000 }).toEqual({
        resident_run_id: run.id, answer_policy: "explicit", reply_kind: "information",
      });
      return announcementKey.final(sourceKey, pendingTurn.id);
    };
    const claimed = (key: string) => withDaemonDb(daemon, db => db.prepare("SELECT handed_at FROM voice_announcements WHERE event_key = ?").get(key));
    const first = await ask("What is the fixture build status?");
    await expect.poll(() => heard(speaker.lastAudio)).toEqual({ voice: launchVoice, text: "The build passed." });
    expect(claimed(first)?.handed_at).toBeTruthy();
    const firstAudio = speaker.lastAudio;
    await api(daemon, "/api/voice/speakers/mute", { sourceKey, muted: true }, "PUT");
    const second = await ask("What is the second fixture build status?");
    await speaker.poll();
    expect(claimed(second)).toBeUndefined();
    expect(speaker.lastAudio).toBe(firstAudio);
  } finally { await speaker.exit(); }
});

test("a typed request marker is hidden while its record awaits verification and after it, and a literal copy stays visible", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await enableVoice(daemon);
  // The line rides only while a session voice could speak: a playing listener and downloaded voices.
  const speaker = await beSpeaker(daemon);
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    await downloadSpeakerVoices(page);
    const agent = await runningAgent(page, daemon, "Finch");
    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat" }, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
    const box = page.getByPlaceholder(/^Reply to this session/);
    const words = "Show the fixture receipt example";
    // Hold both the native binding and its scan cursor in this disposable daemon. Releasing
    // them lets the real scanner verify the existing bytes without another transcript append.
    withDaemonDb(daemon, db => db.exec(`CREATE TRIGGER hold_request_scan BEFORE UPDATE OF request_record_id, scan_offset
      ON operator_request_deliveries WHEN OLD.request_record_id IS NULL BEGIN SELECT RAISE(IGNORE); END`));
    const accepted = page.waitForResponse(r => r.ok() && r.url().endsWith("/inject"));
    const before = page.waitForResponse(async r => r.ok() && r.url().includes(`/sessions/${encodeURIComponent(agent.id)}/transcript?before=`) &&
      (await r.json()).spokenDeferred === true);
    await box.fill(words);
    await box.press("Enter");
    const id = (await (await accepted).json()).pendingTurn.id;
    const marker = requestLine(id, null);
    const delivered = page.locator(`article[data-turn-id="${id}"]`);
    const copied = page.getByRole("article").filter({ hasText: "I copied this request line from the terminal." });
    // Unverified, the record is still Mission Control's own delivery: its line is hidden already.
    await expect(copied).toContainText(marker);
    await expect(delivered).toContainText(words);
    await expect(delivered).not.toContainText("[mission-control:");
    await before;
    withDaemonDb(daemon, db => db.exec("DROP TRIGGER hold_request_scan"));
    const readBinding = () => withDaemonDb(daemon, db => db.prepare("SELECT request_record_id FROM operator_request_deliveries WHERE request_id = ?").get(id))?.request_record_id;
    await expect.poll(readBinding).toEqual(expect.any(String));
    await expect(delivered).toContainText(words);
    await expect(delivered).not.toContainText(marker);
    await expect(copied).toContainText(marker);
    await capture(delivered, "verified-request");
    await capture(copied, "literal-request");
  } finally {
    withDaemonDb(daemon, db => db.exec("DROP TRIGGER IF EXISTS hold_request_scan"));
    await speaker.exit();
  }
});

test("with Voice addressing off a typed message carries no request line", async ({ dashboard: page, daemon }) => {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice", enabled: false }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  await runningAgent(page, daemon, "Finch");
  await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat" }, "PUT");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
  const box = page.getByPlaceholder(/^Reply to this session/);
  await box.fill("Show the fixture receipt example");
  await box.press("Enter");
  // The fixture echoes the prompt's last line as a "copied" turn: with no request line, that is the words.
  const copied = page.getByRole("article").filter({ hasText: "I copied this request line from the terminal." });
  await expect(copied).toContainText("Show the fixture receipt example");
  // The fixture's literal receipt example is not a request line; no turn carries one.
  await expect(page.getByText("An exported receipt looks like this.", { exact: true })).toBeVisible();
  await expect(page.getByRole("article").filter({ hasText: /\[mission-control:(request|spoken-reply) / })).toHaveCount(0);
});

test("conversation names reach spoken replies at the listener and change on reactivation", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    await downloadSpeakerVoices(page);
    const agent = await runningAgent(page, daemon, "Finch");
    const identity = await api<SpeakerSummary>(daemon, "/api/voice/speakers?session=" + encodeURIComponent(agent.id));
    const save = async (name: string) => {
      await openSpokenRepliesSection(page, "Names & captions");
      const field = replies.getByRole("textbox", { name: "Your name" });
      await field.fill(name);
      await field.press("Enter");
      await field.blur();
      const saved = async () => (await api<{ config: { operatorName: string } }>(daemon, "/api/ui/config")).config.operatorName;
      await expect.poll(saved).toBe(name);
      console.log("Spoken replies setting saved", await saved());
    };
    const latest = () => withDaemonDb(daemon, db => db.prepare(`SELECT request_id, reply_kind, final_record_id FROM operator_request_deliveries
      WHERE session_id = ? AND channel = 'voice' ORDER BY delivered_at DESC LIMIT 1`).get(agent.id));
    const say = async (words: string, expected?: string) => {
      await expect.poll(() => speaker.capturing).toBe(true);
      const previous = latest()?.request_id;
      const starts = speaker.acceptedStarts;
      expect((await (await speaker.say("Finch, " + words)).json()).accepted).toBe(true);
      await expect.poll(() => latest()?.request_id, { timeout: 20_000 }).not.toBe(previous);
      if (!expected) {
        console.log("Delivered to Finch", words);
        return;
      }
      await expect.poll(() => speaker.acceptedStarts, { timeout: 30_000 }).toBe(starts + 1);
      await expect.poll(() => speaker.capturing).toBe(true);
      const played = heard(speaker.lastAudio);
      expect(played).toEqual({ voice: identity.voiceId, text: expected });
      expect(latest()).toMatchObject({ reply_kind: "information", final_record_id: expect.any(String) });
      console.log("Finch via spoken_reply, fixture listener WAV", played);
    };
    await save("Avery");
    await say("start conversation mode");
    await say("what is the fixture build status?", "Avery, the build passed.");
    await say("what is the second fixture build status?", "The second build passed.");
    await save("Sam");
    await say("end conversation");
    await say("start conversation mode");
    await say("what is the fixture build status?", "Sam, the build passed.");
  } finally {
    await speaker.exit();
  }
});

test("the conversation composer uses typed spoken requests and direct answers follow scope and addressed intent", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await enableVoice(daemon);
  // Spoken inbox announcements is on by default: an untouched install lists it on under Advanced.
  await openFeatureFlagsAdvanced(page, daemon.baseURL);
  await expect(page.getByText(/Hear direct answers and inbox announcements/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Spoken inbox announcements: on", exact: true })).toBeVisible();
  const speaker = await beSpeaker(daemon);
  try {
    await openSpokenRepliesSection(page, "Answers", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    const scope = replies.getByLabel("When to answer aloud");
    const intent = replies.getByLabel("Addressed messages");
    await expect(scope).toHaveValue("addressed");
    await expect(intent).toHaveValue("questions");
    const other = await page.context().newPage();
    await openSpokenRepliesSection(other, "Answers", daemon.baseURL);
    await other.getByRole("checkbox", { name: "Direct answers" }).uncheck();
    await expect(scope).toBeDisabled();
    await replies.getByRole("checkbox", { name: "Direct answers" }).check();
    await expect(other.getByRole("checkbox", { name: "Direct answers" })).toBeChecked();
    await openSpokenRepliesSection(page, "Playback");
    await replies.getByRole("button", { name: /^Download/ }).click();
    await openSpokenRepliesSection(page, "Answers");
    await capture(replies, "direct-answer-settings");
    await scope.selectOption("explicit");
    await expect(intent).toBeDisabled();
    const peerScope = other.getByLabel("When to answer aloud");
    const peerIntent = other.getByLabel("Addressed messages");
    await expect(peerScope).toHaveValue("explicit");
    const agent = await runningAgent(page, daemon, "Finch");
    const identity = await api<SpeakerSummary>(daemon, "/api/voice/speakers?session=" + encodeURIComponent(agent.id));
    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat" }, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
    const box = page.getByPlaceholder(/^Reply to this session/);
    const composer = page.locator(".transcript-compose").filter({ has: box });
    await expect(composer.getByRole("button", { name: "Send", exact: true })).toBeEnabled({ timeout: 30_000 });
    await expect(composer.getByRole("checkbox", { name: /^Answer aloud/ })).toHaveCount(0);
    await box.fill("Answer aloud: what is the fixture build status?");
    await capture(composer, "conversation-composer");
    // The request line Mission Control appends to this turn is never drawn, not even for the frame
    // before its native record is confirmed: every DOM change from here on is checked for it.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { requestLinesDrawn: string[] }).requestLinesDrawn = seen;
      const check = (node: Node) => {
        const text = node.textContent ?? "";
        if (/\[mission-control:(request|spoken-reply) /u.test(text)) seen.push(text.slice(0, 200));
      };
      new MutationObserver(records => records.forEach(record => {
        if (record.type === "characterData") check(record.target);
        record.addedNodes.forEach(check);
      })).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await box.press("Enter");
    const writtenAnswer = page.getByRole("article").filter({ has: page.getByText("The build passed.", { exact: true }) });
    await expect(writtenAnswer).toBeVisible();
    await expect(writtenAnswer).not.toContainText("[mission-control:final receipt=");
    await expect(page.getByRole("article").filter({ hasText: "Answer aloud: what is the fixture build status?" }).first()).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { requestLinesDrawn: string[] }).requestLinesDrawn),
      "the operator turn never showed its request line").toEqual([]);
    await capture(writtenAnswer, "signed-final-without-receipt");
    await expect.poll(() => heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: "The build passed." });
    await expect.poll(() => speaker.capturing).toBe(true);
    const addressed = "Finch, what is the second fixture build status?";
    expect((await (await speaker.say(addressed)).json()).accepted).toBe(true);
    await expect(box).toHaveValue(addressed);
    expect(heard(speaker.lastAudio)?.text).toBe("The build passed.");
    await box.fill("");
    const sessionButton = page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first();
    await Promise.all([
      page.waitForResponse(response => response.ok() && response.url().endsWith("/api/voice/open-cards") &&
        !response.request().postDataJSON().dictationTarget),
      sessionButton.focus(),
    ]);
    try {
      const latestFinal = (session: string) => withDaemonDb(daemon, db => db.prepare(`SELECT request_id, reply_kind FROM operator_request_deliveries
        WHERE session_id = ? AND channel = 'voice' AND final_record_id IS NOT NULL AND staged_at IS NOT NULL
        ORDER BY delivered_at DESC LIMIT 1`).get(session));
      const checkAddressed = async (words: string, answer: string, kind: string, shouldSpeak: boolean) => {
        const before = latestFinal(agent.id)?.request_id;
        const turns = page.getByRole("article").filter({ has: page.getByText(answer, { exact: true }) });
        const count = await turns.count();
        await expect.poll(() => speaker.capturing).toBe(true);
        expect((await (await speaker.say(words)).json()).accepted).toBe(true);
        await expect(turns).toHaveCount(count + 1, { timeout: 30_000 });
        await expect(turns.last()).toBeVisible();
        await expect.poll(() => {
          const row = latestFinal(agent.id);
          return row && row.request_id !== before ? row.reply_kind : null;
        }, { timeout: 30_000 }).toBe(kind);
        // A daemon round trip lets the synchronous admission callback finish after the scanner binds the final.
        await speaker.poll();
        const key = announcementKey.final(identity.sourceKey, String(latestFinal(agent.id)!.request_id));
        expect(!!withDaemonDb(daemon, db => db.prepare("SELECT 1 FROM voice_announcements WHERE event_key = ?").get(key))).toBe(shouldSpeak);
        if (shouldSpeak) await expect.poll(() => heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: answer });
      };
      await test.step("Explicit scope keeps an addressed question silent after its written final", async () => {
        await checkAddressed("Finch, what is the quiet fixture build status?", "The quiet build passed.", "information", false);
      });
      await peerScope.selectOption("addressed");
      await expect(peerIntent).toBeEnabled();
      const invitation = "Finch, share your thoughts on the fixture build status.";
      await test.step("Questions mode keeps the addressed invitation silent after its written final", async () => {
        await checkAddressed(invitation, "The build looks ready.", "invitation", false);
      });
      await peerIntent.selectOption("invitations");
      await test.step("Invitations mode speaks the same addressed invitation", async () => {
        await checkAddressed(invitation, "The build looks ready.", "invitation", true);
      });
      await peerIntent.selectOption("questions");
      await expect.poll(async () => (await speaker.poll()).capture).toBe(true);
      expect((await (await speaker.say(addressed)).json()).accepted).toBe(true);
    } finally { await other.close(); }
    await expect(page.getByText("The second build passed.", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: "The second build passed." });
    await capture(page.locator(".transcript").filter({ has: box }).first(), "direct-answer-conversation");
    const pasted = "Answer aloud: this line is copied from a transcript.";
    await page.context().grantPermissions(["clipboard-write"], { origin: daemon.baseURL });
    await page.evaluate(value => navigator.clipboard.writeText(value), pasted);
    await box.press("ControlOrMeta+v");
    await expect(box).toHaveValue(pasted);
    await box.press("ControlOrMeta+z");
    await expect(box).toHaveValue("");
    await box.press("ControlOrMeta+Shift+z");
    await expect(box).toHaveValue(pasted);
    // Delete the typed first copy while retaining the identical pasted second copy.
    await box.fill("");
    await box.fill(pasted);
    await box.press("End");
    await box.press("ControlOrMeta+v");
    await expect(box).toHaveValue(pasted + pasted);
    await box.evaluate((field: HTMLTextAreaElement, length) => field.setSelectionRange(0, length), pasted.length);
    await box.press("Backspace");
    await expect(box).toHaveValue(pasted);
    const sent = page.waitForResponse(response => response.ok() && response.url().endsWith("/inject"));
    await box.press("Enter");
    expect((await sent).request().postDataJSON()).toMatchObject({ text: pasted, answerCommand: false });
    await expect(page.getByText(pasted, { exact: true }).first()).toBeVisible();
    expect(heard(speaker.lastAudio)?.text).toBe("The second build passed.");
    await api(daemon, "/api/voice/config", { listeningMode: "push-to-talk" }, "PUT");
    const state = async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state;
    const shortcut = await beVoiceShortcut(daemon, await state());
    try {
      await shortcut.set(true);
      await expect.poll(async () => (await state()).mode).toBe("push-to-talk");
      await box.fill("Answer aloud: report the fixture build status while I hold the talk key.");
      const accepted = page.waitForResponse(response => response.ok() && response.url().endsWith("/inject"));
      await box.press("Enter");
      const { pendingTurn } = await (await accepted).json();
      await expect.poll(() => withDaemonDb(daemon, db => db.prepare("SELECT final_record_id FROM operator_request_deliveries WHERE request_id = ?").get(pendingTurn.id))?.final_record_id, { timeout: 30_000 }).toEqual(expect.any(String));
      expect(heard(speaker.lastAudio)?.text).toBe("The second build passed.");
      await shortcut.set(false);
      await expect.poll(() => heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: "The build passed." });
    } finally { shortcut.stop(); }
    const exampleSend = page.waitForResponse(response => response.ok() && response.url().endsWith("/inject"));
    await box.fill("Show the fixture receipt example");
    await box.press("Enter");
    const example = page.getByRole("article").filter({ hasText: "An exported receipt looks like this." });
    await expect(example).toContainText("[mission-control:final receipt=11111111-2222-4333-8444-555555555555]");
    await capture(example, "literal-receipt-example");
    const marker = requestLine((await (await exampleSend).json()).pendingTurn.id, null);
    const delivered = page.getByRole("article").filter({ hasText: "Show the fixture receipt example" });
    const copied = page.getByRole("article").filter({ hasText: "I copied this request line from the terminal." });
    await expect(delivered).toBeVisible();
    await expect(delivered).not.toContainText(marker);
    await expect(copied).toContainText(marker);
    await capture(copied, "literal-operator-request-line");
    await page.locator(".detail-body").focus();
    await page.keyboard.press("Meta+f");
    const find = page.getByRole("searchbox", { name: "Find in conversation" });
    await find.fill(marker);
    const results = page.getByRole("complementary", { name: "Search results" });
    await expect(results.getByRole("button").filter({ hasText: "Show the fixture receipt example" })).toHaveCount(0);
    await expect(copied.locator("mark")).toContainText(marker);
    await find.press("Escape");
    await box.fill("Wait for the probe steer");
    await box.press("Enter");
    await expect(box).toHaveValue("");
    await expect.poll(async () => (await api<Session[]>(daemon, "/api/sessions")).find(s => s.id === agent.id)?.state).toBe("working");
    const edit = page.getByRole("button", { name: "Edit", exact: true }).last();
    const command = "Answer aloud: check the queued build.";
    await box.fill(command);
    await box.press("Enter");
    await edit.click();
    await expect(box).toHaveValue(command);
    await box.fill("Did CI pass? Answer aloud.");
    const image = await page.evaluateHandle(() => {
      const png = atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(png, c => c.charCodeAt(0))], "build.png", { type: "image/png" }));
      return transfer;
    });
    await box.dispatchEvent("drop", { dataTransfer: image });
    await image.dispose();
    await expect(page.getByRole("button", { name: /Preview build.png/ })).toBeVisible();
    const attached = page.waitForResponse(response => response.ok() && response.url().endsWith("/inject"));
    await box.press("Enter");
    const attachmentSend = (await attached).request().postDataJSON();
    expect(attachmentSend.answerCommand).toBe(true);
    expect(attachmentSend.answerAloud).toBeUndefined();
    await edit.click();
    await expect(box).toHaveValue(attachmentSend.text);
    const correctedText = attachmentSend.text.replace("Did CI pass?", "Did the CI build pass?");
    await box.fill(correctedText);
    const correction = page.waitForResponse(response => response.ok() && response.url().endsWith("/inject"));
    await box.press("Enter");
    expect((await correction).request().postDataJSON().answerCommand).toBe(true);
    await edit.click();
    await expect(box).toHaveValue(correctedText);
    await box.fill(correctedText.replace(" Answer aloud.", ""));
    const edited = page.waitForResponse(response => response.ok() && response.url().endsWith("/inject"));
    await box.press("Enter");
    const editedTurn = (await (await edited).json()).pendingTurn;
    expect(editedTurn.answerChoice).toBeUndefined();
    expect(editedTurn.answerCommand).toBeUndefined();

    await test.step("Resending a recalled legacy reply drops its checked spoken-answer choice", async () => {
      await expect(box).toHaveValue("");
      const text = "Check the legacy queued build.";
      const { pendingTurn } = await api<{ pendingTurn: { answerChoice?: boolean } }>(
        daemon, "/api/sessions/" + encodeURIComponent(agent.id) + "/inject",
        { text, buffer: true, answerAloud: true },
      );
      expect(pendingTurn.answerChoice).toBe(true);
      const legacyRow = page.locator(".pending-turn").filter({ has: page.getByText(text, { exact: true }) });
      await legacyRow.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(box).toHaveValue(text);
      const resent = page.waitForResponse(response => response.ok() && response.url().endsWith("/inject"));
      await box.press("Enter");
      const payload = (await resent).request().postDataJSON();
      expect(payload.text).toBe(text);
      expect(payload).not.toHaveProperty("answerAloud");
    });
  } finally { await speaker.exit(); }
});

// On its own, because its page comes from a development server that compiles on demand. At the end
// of the test above, that used up what a busy CI runner had left of the time limit.
test("the send box outside the conversation takes a spoken-answer choice until its speaker is muted", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  const speaker = await beSpeaker(daemon);
  try {
    await openSpokenRepliesSection(page, "Answers", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    await replies.getByRole("checkbox", { name: "Direct answers" }).check();
    await openSpokenRepliesSection(page, "Playback");
    await replies.getByRole("button", { name: /^Download/ }).click();
    await openSpokenRepliesSection(page, "Answers");
    await replies.getByLabel("When to answer aloud").selectOption("explicit");
    const agent = await runningAgent(page, daemon, "Finch");
    const identity = await api<SpeakerSummary>(daemon, "/api/voice/speakers?session=" + encodeURIComponent(agent.id));
    // The console hands its Send shortcut to the transcript. Mount the real fallback
    // without that owner, just as the ActionBar voice-indicator spec does.
    const dev = await startDevDashboard(daemon);
    try {
      await page.goto(dev.origin);
      const fixture = fileURLToPath(new URL("../fixtures/voice-action-bar-mount.tsx", import.meta.url));
      await page.evaluate(async path => (await import(/* @vite-ignore */ `/@fs${path}`)).mountFallback(), fixture);
      const sendBox = page.getByPlaceholder("Message to send…", { exact: true });
      const sendBar = page.locator(".compose").filter({ has: sendBox });
      const sendChoice = sendBar.getByRole("checkbox", { name: /^Answer aloud/ });
      await expect(sendChoice).toBeEnabled();
      await sendChoice.check();
      await sendBox.fill("Check this build.");
      await capture(sendBar, "send-box-answer-aloud");
      const barSend = page.waitForResponse(response => response.ok() && response.url().endsWith("/send"));
      await sendBox.press("Enter");
      expect((await barSend).request().postDataJSON().answerAloud).toBe(true);
      await expect(sendChoice).not.toBeChecked();
      await api(daemon, "/api/voice/speakers/mute", { sourceKey: identity.sourceKey, muted: true }, "PUT");
      await expect(sendChoice).toBeDisabled({ timeout: 10_000 });
      await expect(sendChoice).toHaveAccessibleName(/This speaker is muted/);
      await capture(sendBar, "send-box-answer-unavailable");
    } finally { dev.stop(); }
  } finally { await speaker.exit(); }
});

test("a saved dashboard launch without a pause override speaks its initial answer once", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  await api(daemon, "/api/harnesses/config", { sessionRuntime: { codex: "sdk" } }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    await downloadSpeakerVoices(page);
    const title = "Check the spoken adapter probe";
    const intent = "Answer aloud: Did the probe pass? Check the spoken adapter probe.";
    const task = await api<{ id: string; status: string }>(daemon, "/api/tasks", {
      kind: "ship", agent: "codex", title, intent, repoRoot: daemon.repo, workflowId: null, backlog: true, enabled: false,
    });
    expect(task.status).toBe("backlog");
    await api(daemon, "/api/ui/config", { layout: "board", conversationView: "chat" }, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.reload();
    const edit = page.locator(".bl-card").getByRole("button", { name: title, exact: true });
    await expect(edit).toBeVisible();
    await edit.click();
    const editor = page.getByRole("dialog", { name: "Edit a backlog task" });
    await expectContentClearsBorder(editor);
    await expect(editor.getByPlaceholder("What should this agent do?")).toHaveValue(intent);
    const url = daemon.baseURL + "/api/tasks/" + task.id + "/dispatch";
    // The button normally claims the optional pause override. Forward its actual POST
    // to the daemon without that field, preserving the parked-task override and caller.
    await page.route(url, route => {
      const data = route.request().postDataJSON();
      delete data.overridePauseHold;
      return route.continue({ postData: JSON.stringify(data) });
    });
    const launched = page.waitForResponse(url);
    await editor.getByRole("button", { name: "Dispatch now" }).click();
    const response = await launched;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).not.toHaveProperty("overridePauseHold");

    const delivery = (taskId: string) => withDaemonDb(daemon, db => db.prepare(`SELECT d.request_id, d.session_id, d.answer_policy, d.final_record_id
      FROM tasks t JOIN operator_request_deliveries d ON d.request_id = t.operator_dispatch_request_id
      WHERE t.id = ? AND d.session_id = t.session_id`).get(taskId));
    await expect.poll(() => delivery(task.id)?.final_record_id, { timeout: 30_000 }).toBeTruthy();
    const row = delivery(task.id)!;
    expect(row.answer_policy).toBe("explicit");
    const session = encodeURIComponent(String(row.session_id));
    const identity = await api<SpeakerSummary>(daemon, "/api/voice/speakers?session=" + session);
    await expect.poll(() => heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: "The probe passed." });
    const key = announcementKey.final(identity.sourceKey, String(row.request_id));
    expect(withDaemonDb(daemon, db => db.prepare("SELECT handed_at FROM voice_announcements WHERE event_key = ?").get(key))?.handed_at).toBeTruthy();
    await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
    await page.reload();
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: title, exact: true }).click();
    const answer = page.getByRole("article").filter({ has: page.getByText("The probe passed.", { exact: true }) });
    await expect(answer).toBeVisible();
    await capture(answer, "saved-launch-initial-answer");
    expect(speaker.audioCount).toBe(1);
    expect(speaker.acceptedStarts).toBe(1);
  } finally { await speaker.exit(); }
});

for (const visibility of ["buffered", "visible"] as const) {
  const scenario = visibility === "buffered" ? "stays buffered until the plain final" : "reaches the responder before the final";
  test(`a late Codex SDK steer ${scenario} and only the first answer plays exactly once`, async ({ dashboard: page, daemon }) => {
    await enableVoice(daemon);
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
    await api(daemon, "/api/harnesses/config", { sessionRuntime: { codex: "sdk" } }, "PUT");
    const speaker = await beSpeaker(daemon);
    try {
      await openVoiceTab(page, "Spoken replies", daemon.baseURL);
      await downloadSpeakerVoices(page);
      const task = await api<{ id: string }>(daemon, "/api/tasks", { kind: "ship", agent: "codex",
        title: "Late steer", intent: "Check the build.", workflowId: null, repoRoot: daemon.repo });
      let session: Session | undefined;
      await expect.poll(async () => {
        session = (await api<Session[]>(daemon, "/api/sessions")).find(s => s.task?.id === task.id && s.agentSessionId);
        return session?.id;
      }, { timeout: 60_000 }).toBeTruthy();
      const path = "/api/sessions/" + encodeURIComponent(session!.id);
      const send = async (text: string) => (await api<{ pendingTurn: { id: string; revision: number } }>(
        daemon, path + "/send", { text, submit: true, answerAloud: true })).pendingTurn;
      const timing = visibility === "buffered" ? "with the next steer buffered" : "until another input";
      const first = await send(`Hold the spoken adapter probe ${timing}. Did the probe pass?`);
      const responseFile = join(daemon.recordDir, "codex", "before-late-steer.txt");
      await expect.poll(() => existsSync(responseFile), { timeout: 30_000 }).toBe(true);
      const instruction = readFileSync(responseFile, "utf8");
      expect(instruction).toContain(first.id);
      expect(instruction).not.toContain("[mission-control:final receipt=");
      const lookup = (requestId: string) => withDaemonDb(daemon, db => db.prepare("SELECT receipt, final_record_id FROM operator_request_deliveries WHERE request_id = ?").get(requestId));
      expect(lookup(first.id)).toEqual({ receipt: null, final_record_id: null });

      const second = await send("Also check deployment.");
      await api(daemon, path + "/pending-turns/" + second.id + "/deliver", { action: "steer", revision: second.revision });
      await expect.poll(() => lookup(second.id)).toEqual({ receipt: null, final_record_id: null });
      if (visibility === "buffered") {
        expect(lookup(first.id)?.final_record_id).toBeNull();
        writeFileSync(join(daemon.recordDir, "codex", "release-first-final"), "");
      }
      await expect.poll(() => lookup(first.id)?.final_record_id, { timeout: 30_000 }).toBeTruthy();
      const receipt = lookup(first.id)?.receipt;
      expect(receipt).toEqual(visibility === "visible" ? expect.any(String) : null);
      expect(lookup(second.id)).toEqual({ receipt: null, final_record_id: null });
      const native = readFileSync(session!.transcriptPath!, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const expectedFinal = "The probe passed on the current build." + (receipt ? "\n\n[mission-control:final receipt=" + receipt + "]" : "");
      const accepted = native.findIndex(rec => rec.payload?.type === "user_message" && rec.payload.message.includes(second.id));
      expect(accepted).toBeGreaterThanOrEqual(0);
      expect(native.slice(accepted + 1).filter(rec => rec.payload?.type === "agent_message" && rec.payload.message === expectedFinal)).toHaveLength(1);

      const identity = await api<SpeakerSummary>(daemon, "/api/voice/speakers?session=" + encodeURIComponent(session!.id));
      await expect.poll(() => heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: "The probe passed." });
      expect(speaker.audioCount).toBe(1);
      const claim = (key: string) => withDaemonDb(daemon, db => db.prepare("SELECT handed_at FROM voice_announcements WHERE event_key = ?").get(key));
      expect(claim(announcementKey.final(identity.sourceKey, first.id))?.handed_at).toBeTruthy();
      expect(claim(announcementKey.final(identity.sourceKey, second.id))).toBeUndefined();
    } finally { await speaker.exit(); }
  });
}

test("typed work speaks its start and a private final cue with direct answers off", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    await openSpokenRepliesSection(page, "Answers", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    const peer = await page.context().newPage();
    await openSpokenRepliesSection(peer, "Announcements", daemon.baseURL);
    await replies.getByLabel("Direct answers", { exact: true }).uncheck();
    await openSpokenRepliesSection(page, "Announcements");
    for (const name of ["Work started", "Completion acknowledgment"]) {
      const control = replies.getByRole("checkbox", { name, exact: true });
      await expect(control).not.toBeChecked();
      await control.check();
      await expect(peer.getByRole("checkbox", { name, exact: true })).toBeChecked();
    }
    await downloadSpeakerVoices(page);
    await capture(replies, "work-settings");
    const session = await runningAgent(page, daemon, "Finch");
    const identity = await api<SpeakerSummary>(daemon, "/api/voice/speakers?session=" + encodeURIComponent(session.id));
    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat" }, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
    const composer = page.getByPlaceholder(/^Reply to this session/);
    await composer.fill("Fix CI for the spoken adapter probe.");
    await composer.press("Enter");
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 }).toEqual({ voice: identity.voiceId, text: "I’m on it." });
    writeFileSync(join(daemon.recordDir, "release-work-final"), "");
    await expect(page.getByRole("article").getByText("The probe passed.", { exact: true })).toBeVisible();
    await expect.poll(() => heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: "My reply is ready." });
    expect(speaker.audioCount).toBe(2);
    await peer.close();
  } finally { await speaker.exit(); }
});

// The dominant reason staged replies never confirmed: Claude's parent chain branches at
// parallel tool results and continues through scaffolding attachments, so the final the
// agent staged was never attributed to its request and its line never queued.
test("a Claude work final reached through parallel tool results and an attachment speaks its completion cue once", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    await openSpokenRepliesSection(page, "Announcements", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    const completion = replies.getByRole("checkbox", { name: "Completion acknowledgment", exact: true });
    await completion.check();
    await expect(completion).toBeChecked();
    await downloadSpeakerVoices(page);
    const session = await runningAgent(page, daemon, "Finch");
    const identity = await api<SpeakerSummary>(daemon, "/api/voice/speakers?session=" + encodeURIComponent(session.id));
    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat" }, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
    const composer = page.getByPlaceholder(/^Reply to this session/);
    await composer.fill("Fix CI for the spoken adapter probe with parallel checks.");
    await composer.press("Enter");
    await expect(page.getByRole("article").getByText("The probe passed.", { exact: true })).toBeVisible({ timeout: 30_000 });
    const delivery = () => withDaemonDb(daemon, db => db.prepare(`SELECT request_id, receipt, staged_at, final_record_id, final_evidence
      FROM operator_request_deliveries WHERE session_id = ? AND reply_kind = 'work'`).get(session.id));
    // Staged with ordinary instructions: native ownership, not a receipt, attributes the final.
    await expect.poll(() => delivery()?.staged_at).toEqual(expect.any(Number));
    expect(delivery()?.receipt).toBeNull();
    await expect.poll(() => delivery()?.final_record_id, { timeout: 15_000 }).toEqual(expect.any(String));
    expect(delivery()?.final_evidence).toBe("parent-chain");
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 20_000 }).toEqual({ voice: identity.voiceId, text: "My reply is ready." });
    const key = announcementKey.final(identity.sourceKey, String(delivery()!.request_id));
    expect(withDaemonDb(daemon, db => db.prepare("SELECT handed_at FROM voice_announcements WHERE event_key = ?").get(key))?.handed_at).toBeTruthy();
    expect(speaker.audioCount).toBe(1);
    await capture(page.getByRole("article").filter({ hasText: "The probe passed." }).last(), "parallel-tools-final");
  } finally { await speaker.exit(); }
});

test("resident work uses its pinned voice for start and final, and live mute silences only the pending final", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    await openSpokenRepliesSection(page, "Answers", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    await replies.getByRole("checkbox", { name: "Direct answers", exact: true }).uncheck();
    await openSpokenRepliesSection(page, "Announcements");
    await replies.getByRole("checkbox", { name: "Work started", exact: true }).check();
    await replies.getByRole("checkbox", { name: "Completion acknowledgment", exact: true }).check();
    await downloadSpeakerVoices(page);
    const { launchVoice, sessionId, run, sourceKey } = await launchResidentWithPinnedVoice(daemon);
    const path = "/api/sessions/" + encodeURIComponent(sessionId);
    const release = join(daemon.recordDir, "release-work-final");
    const handoff = (key: string) => withDaemonDb(daemon, db => db.prepare("SELECT handed_at FROM voice_announcements WHERE event_key = ?").get(key));
    for (const muteBeforeFinal of [false, true]) {
      const before = speaker.audioCount;
      const { pendingTurn } = await api<{ pendingTurn: { id: string } }>(daemon, path + "/send",
        { text: "Fix CI for the spoken adapter probe.", submit: true });
      await expect.poll(() => speaker.audioCount, { timeout: 30_000 }).toBe(before + 1);
      expect(heard(speaker.lastAudio)).toEqual({ voice: launchVoice, text: "I’m on it." });
      expect(handoff(announcementKey.start(sourceKey, pendingTurn.id))?.handed_at).toBeTruthy();
      if (muteBeforeFinal) await api(daemon, "/api/voice/speakers/mute", { sourceKey, muted: true }, "PUT");
      writeFileSync(release, "");
      await expect.poll(async () => {
        const finalId = withDaemonDb(daemon, db => db.prepare(`SELECT final_record_id FROM operator_request_deliveries
          WHERE request_id = ? AND session_id = ? AND resident_run_id = ? AND reply_kind = 'work'`)
          .get(pendingTurn.id, sessionId, run.id)?.final_record_id);
        if (!finalId) return null;
        const transcript = await api<{ messages: Array<{ id: string; role: string; text: string }> }>(daemon, path + "/transcript");
        const final = transcript.messages.find(message => message.id === finalId && message.role === "assistant");
        return final && (parseWrittenReply(final.text)?.answer ?? final.text);
      }, { timeout: 30_000 }).toBe("The probe passed.");
      unlinkSync(release);
      const key = announcementKey.final(sourceKey, pendingTurn.id);
      if (muteBeforeFinal) {
        await speaker.poll();
        expect(handoff(key)).toBeUndefined();
        expect(speaker.audioCount).toBe(before + 1);
      } else {
        await expect.poll(() => heard(speaker.lastAudio)).toEqual({ voice: launchVoice, text: "My reply is ready." });
        expect(handoff(key)?.handed_at).toBeTruthy();
        expect(speaker.audioCount).toBe(before + 2);
      }
    }
  } finally { await speaker.exit(); }
});

test("speaker overlay catches up after delayed delivery without replaying words on stale progress", async ({ dashboard, daemon }) => {
  await checkDelayedDelivery(dashboard, daemon, "fast");
});

test("speaker overlay retries a failed first progress read and catches up during playback", async ({ dashboard, daemon }) => {
  await checkDelayedDelivery(dashboard, daemon, "failed");
});

test("speaker overlay tracks live playback when the initial snapshot and both progress responses arrive 700 ms late", async ({ dashboard, daemon }) => {
  await checkDelayedDelivery(dashboard, daemon, "slow");
});

async function checkDelayedDelivery(page: Page, daemon: DaemonHandle, refresh: "fast" | "failed" | "slow") {
  const slowRefresh = refresh === "slow";
  await enableVoice(daemon);
  for (const id of ["voice-spoken-replies", "voice-speaker-overlay"]) {
    await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled: true }, "PUT");
  }
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    await downloadSpeakerVoices(page);
    await openSpokenRepliesSection(page, "Names & captions");
    await replies.getByRole("checkbox", { name: "Live captions" }).check();
    const wren = await runningAgent(page, daemon, "Wren");

    // Hold the real start frame unchanged. No later active frame can help the
    // dashboard catch up, and the listener's stop still comes through normally.
    type HeldPlayback = Window & { deliverStart(): void; snapshotDelayMs?: number };
    await page.addInitScript(delaySnapshot => {
      window.EventSource = class extends EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          if (String(url) !== "/events") return;
          let queued: MessageEvent[] | undefined;
          this.addEventListener("message", event => {
            if (!event.isTrusted) return;
            const frame = JSON.parse(event.data);
            // Keep the real connection timestamp and preserve stream order as
            // the initial snapshot and any frames behind it wait for delivery.
            if (delaySnapshot && frame.type === "snapshot") {
              const received = performance.now();
              queued = [];
              window.setTimeout(() => {
                (window as HeldPlayback).snapshotDelayMs = performance.now() - received;
                for (const pending of queued!) this.onmessage?.(pending);
                queued = undefined;
              }, 701);
            }
            if (queued) {
              event.stopImmediatePropagation();
              queued.push(event);
              return;
            }
            if (frame.type !== "voice_state") return;
            const caption = frame.state.speech.overlay?.current?.caption;
            if (!caption) return;
            event.stopImmediatePropagation();
            (window as HeldPlayback).deliverStart ??= () => this.onmessage?.(event);
          });
        }
      };
    }, slowRefresh);
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.reload();
    if (slowRefresh) {
      await expect.poll(() => page.evaluate(() => (window as HeldPlayback).snapshotDelayMs)).toBeGreaterThanOrEqual(700);
    }
    await expect(page.getByRole("navigation", { name: "The Line" })).toBeVisible();
    if (!slowRefresh) await pausePlaybackClock(page);
    // The slow case needs 2.4 seconds of the line in real time, so it plays a longer one.
    await postReport(daemon, wren, slowRefresh ? "Delayed update on a slow network" : "Delayed update");
    await expect.poll(() => page.evaluate(() => !!(window as HeldPlayback).deliverStart)).toBe(true);
    const deliver = () => page.evaluate(() => (window as HeldPlayback).deliverStart());
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const line = overlay.locator("p");
    const playback = async () => {
      const { state } = await api<{ state: VoiceState }>(daemon, "/api/voice/mute");
      return state.speech.overlay!.current!.caption!;
    };
    const waitForPlayback = (ms: number) => expect.poll(async () => (await playback()).elapsedMs,
      { intervals: [20] }).toBeGreaterThanOrEqual(ms);
    // Leave both monotonic clocks running in the sustained latency case.
    await waitForPlayback(1000);
    const samples: VoiceState[] = [];
    let requests = 0;
    let delivered = 0;
    await page.route("**/api/voice/mute", async route => {
      if (route.request().method() !== "GET") return route.continue();
      requests++;
      if (refresh === "failed" && requests === 1) return route.fulfill({ status: 503 });
      const response = await route.fetch();
      const { state } = await response.json() as { state: VoiceState };
      samples.push(state);
      if (slowRefresh) {
        if (samples.length === 2) {
          // The first correction should already include words spoken in transit.
          await expect(line).toContainText("I published “Delayed update", { timeout: 250 });
          await capture(overlay, "retry-in-flight");
        }
        // Queue each response only after the real daemon has sampled the part.
        await waitForPlayback(state.speech.overlay!.current!.caption!.elapsedMs + 700);
        if (samples.length === 1) await capture(overlay, "progress-in-flight");
      }
      await route.fulfill({ response });
      delivered++;
    });
    await expect(overlay).toHaveCount(0);
    await deliver();
    await expect(line).toHaveText("I");
    if (!slowRefresh) {
      if (refresh === "fast") await capture(overlay, "delayed-start");
      await page.clock.runFor(200);
    }
    const expectedReads = slowRefresh ? 2 : 1;
    await expect.poll(() => delivered, { intervals: [20], timeout: 3000 }).toBe(expectedReads);
    const first = samples[0]!.speech.overlay!.current!.caption!;
    const part = samples.at(-1)!.speech.overlay!.current!.caption!;
    expect(first.elapsedMs).toBeGreaterThanOrEqual(1000);
    if (slowRefresh) {
      expect(part).toMatchObject({ jobId: first.jobId, part: first.part });
      expect(part.elapsedMs).toBeGreaterThanOrEqual(first.elapsedMs + 700);
    }
    const live = slowRefresh ? await playback() : part;
    if (slowRefresh) {
      expect(live).toMatchObject({ jobId: part.jobId, part: part.part });
      expect(live.elapsedMs).toBeGreaterThanOrEqual(part.elapsedMs + 700);
    }
    const words = live.text.split(" ");
    const count = Math.min(words.length, 1 + Math.floor(live.elapsedMs * words.length / live.durationMs));
    expect(count).toBeGreaterThan(1);
    if (slowRefresh) expect(count).toBeGreaterThan(1 + Math.floor(part.elapsedMs * words.length / part.durationMs));
    const caughtUp = words.slice(0, count).join(" ");
    // Another word can become due between the sample and the DOM read.
    // Keep the assertion shorter than the missing progress so a lagging timer cannot catch up.
    await expect.poll(async () => (await line.innerText()).startsWith(caughtUp), { timeout: 150, intervals: [10] }).toBe(true);
    expect(speaker.playing).toBe(true);
    await capture(overlay, refresh === "failed" ? "recovered-read" : slowRefresh ? "sustained-latency" : "resynced");
    // Redelivering the stale start cannot rewind the line or start a polling loop.
    const beforeReplay = await line.innerText();
    await deliver();
    expect((await line.innerText()).startsWith(beforeReplay)).toBe(true);
    if (!slowRefresh) {
      await page.clock.runFor(450);
      await expect(line).not.toHaveText(beforeReplay);
      // Let the real listener reach the words revealed by the virtual clock.
      await waitForPlayback(part.elapsedMs + 450);
    }
    const advanced = await line.innerText();
    expect(advanced.startsWith(beforeReplay)).toBe(true);
    expect(samples).toHaveLength(expectedReads);
    expect(requests).toBe(refresh === "fast" ? 1 : 2);
    if (process.env.MC_E2E_EVIDENCE && refresh === "failed") {
      console.log("Recovered after HTTP 503", { requests, successfulReads: samples.length, caughtUp, advanced });
    }
    expect(speaker.playing).toBe(true);
    await speaker.end("stopped");
    await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
    if (!slowRefresh) await page.clock.runFor(500);
    await expect(line).toHaveText(advanced);
  } finally { await speaker.exit(); }
}

type HeldPlaybackEvents = Window & {
  playbackStream: EventSource;
  headProbes?: { started: number; inFlight: number };
  handshakeMs?: number;
  replayActive?(): void;
  holdOptIn?: boolean;
  releaseOptIn?(): void;
  releaseMode?(): void;
  releasePreference?(): void;
  releaseDisabled?(): void;
  releaseStop?(): void;
  releaseOptOut?(): number;
  releaseStart?(): void;
  releaseNextStop?(): void;
};

// Let the first speaker through, then hold settings and handoff events so
// the progress read can arrive first.
async function withHeldPlaybackEvents(page: Page, daemon: DaemonHandle,
  run: (wren: Session, speaker: Awaited<ReturnType<typeof beSpeaker>>) => Promise<void>, liveCaptions = true) {
  await enableVoice(daemon);
  for (const id of ["voice-spoken-replies", "voice-speaker-overlay"]) {
    await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled: true }, "PUT");
  }
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    await downloadSpeakerVoices(page);
    const wren = await runningAgent(page, daemon, "Wren");
    await api(daemon, "/api/voice/config", { listeningMode: "push-to-talk", spokenReplies: { liveCaptions } }, "PUT");
    await page.addInitScript(() => {
      const win = window as HeldPlaybackEvents;
      // Count the overlay's clock probes, so a test can pause the page clock between two of them.
      const probes = win.headProbes = { started: 0, inFlight: 0 };
      const nativeFetch = window.fetch;
      window.fetch = (input, init) => {
        const response = nativeFetch(input, init);
        if (init?.method === "HEAD" && String(input) === "/api/voice/config") {
          probes.started++;
          probes.inFlight++;
          const done = () => { probes.inFlight--; };
          response.then(done, done);
        }
        return response;
      };
      window.EventSource = class extends EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          if (String(url) !== "/events") return;
          win.playbackStream = this;
          // How long the first snapshot took to arrive. The overlay's own reading is never shorter.
          const opened = performance.now();
          this.addEventListener("message", event => {
            if (win.handshakeMs === undefined && JSON.parse(event.data).type === "snapshot") win.handshakeMs = performance.now() - opened;
          });
          let heldStop: VoiceState["speech"]["overlay"];
          this.addEventListener("message", event => {
            const frame = JSON.parse(event.data);
            if (frame.type !== "voice_state") return;
            const overlay = frame.state.speech.overlay;
            if (win.holdOptIn && overlay?.current?.caption) {
              win.releaseOptIn ??= () => this.onmessage?.(event);
            } else if (heldStop && win.releaseStart && overlay?.current) {
              // Deliver the new display preference with the earlier playback
              // revision. Finch's start and caption data remain withheld.
              win.releasePreference ??= () => {
                frame.state.speech.overlay = { ...heldStop, captions: overlay.captions };
                this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
              };
            } else if (win.replayActive && overlay?.current?.caption && !frame.state.pushToTalkSession) {
              win.releaseMode ??= () => this.onmessage?.(event);
            } else if (win.releaseOptOut && overlay?.current && !overlay.captions) {
              win.releaseStart ??= () => this.onmessage?.(event);
            } else if (win.replayActive && (!overlay || (overlay.current && !overlay.captions))) {
              win.releaseDisabled ??= () => this.onmessage?.(event);
            } else if (overlay?.stoppedAt !== undefined && win.releaseStart) {
              win.releaseNextStop ??= () => this.onmessage?.(event);
            } else if (overlay?.stoppedAt !== undefined && !overlay.captions) {
              heldStop ??= overlay;
              win.releaseOptOut ??= () => {
                this.onmessage?.(event);
                return overlay.playbackRevision;
              };
            } else if (overlay?.stoppedAt !== undefined) {
              win.releaseStop ??= () => this.onmessage?.(event);
            } else if (win.releaseStop && overlay?.current) {
              win.releaseStart ??= () => {
                delete win.releaseStop;
                this.onmessage?.(event);
              };
            } else {
              if (overlay?.current?.caption) win.replayActive = () => this.onmessage?.(event);
              return;
            }
            event.stopImmediatePropagation();
          });
        }
      };
    });
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.reload();
    await expect(page.getByRole("navigation", { name: "The Line" })).toBeVisible();
    await run(wren, speaker);
  } finally { await speaker.exit(); }
}

type ClockProbe = {
  sent: number;
  received?: number;
  ok?: boolean;
  status?: number;
  error?: "AbortError" | "TimeoutError" | "TypeError" | "other";
  cancellation?: "deadline-suppressed" | "forwarded";
};
type LateSnapshot = Window & { snapshotDelivered?: boolean; clockProbes?: ClockProbe[] };

const acrossProbe = new WeakMap<TestInfo, { page: Page; trail: ReturnType<typeof createTrail> }>();

// eslint-disable-next-line no-empty-pattern -- Playwright requires destructuring even for a hook with no fixtures.
test.afterEach(async ({}, testInfo) => {
  const pending = acrossProbe.get(testInfo);
  if (!pending) return;
  // Browser timestamps can jump during clock installation; route marks use the runner's clock.
  await attachTrail(testInfo, "playback-clock-probe", pending.trail, () => pending.page.evaluate(() => {
    const win = window as LateSnapshot;
    return { snapshotDelivered: !!win.snapshotDelivered, firstProbe: win.clockProbes?.[0] ?? null };
  }));
});

// `pausePlaybackClock` installs the clock at the page's time origin, which restarts `performance`
// near zero, then pauses it at the current time, which brings it back. On a loaded runner the
// overlay's first clock probe can still be in flight across the install and land between the two,
// read earlier than it was sent. Reproduce that every time: reload with the first stream snapshot
// late, so the handshake is too wide and the overlay probes as soon as the snapshot lands, and
// release that probe only once the clock is installed. Any later probe waits for the pause, as
// one sent after the install does on the runner.
//
// The overlay abandons a probe 500 ms after sending it, on a deadline set before the install, and
// that deadline once had to cover the hold, the install and the daemon's answer. On some CI
// runners it did not: the deadline ran out after the install but before the answer, so the held
// probe failed with a `TimeoutError` and never landed across the install. The held probe keeps
// the overlay's own cancel but not that deadline, and the route holds it past the deadline every
// time, so the runner's speed no longer decides the outcome.
async function pausePlaybackClockAcrossProbe(page: Page) {
  const testInfo = test.info();
  const trail = createTrail();
  acrossProbe.set(testInfo, { page, trail });
  await page.addInitScript(() => {
    const win = window as LateSnapshot;
    const fetch = window.fetch;
    window.fetch = (input, init) => {
      if (!win.snapshotDelivered || init?.method !== "HEAD" || String(input) !== "/api/voice/config") return fetch(input, init);
      // Mark this page's probes, with the origin the clock is installed at.
      const headers = new Headers(init.headers);
      headers.set("x-e2e-time-origin", String(performance.timeOrigin));
      const probe: ClockProbe = { sent: performance.now() };
      const probes = win.clockProbes ??= [];
      probes.push(probe);
      let signal = init.signal;
      if (probes.length === 1 && init.signal) {
        // The first marked probe is the one the route holds across the install.
        const overlay = init.signal;
        const held = new AbortController();
        const follow = () => {
          const deadline = (overlay.reason as Error | undefined)?.name === "TimeoutError";
          probe.cancellation = deadline ? "deadline-suppressed" : "forwarded";
          if (!deadline) held.abort(overlay.reason);
        };
        if (overlay.aborted) follow();
        else overlay.addEventListener("abort", follow, { once: true });
        signal = held.signal;
      }
      const response = fetch(input, { ...init, headers, signal });
      void response.then(res => Object.assign(probe, { received: performance.now(), ok: res.ok, status: res.status }),
        (error: unknown) => {
          const name = (error as Error | undefined)?.name;
          Object.assign(probe, { received: performance.now(), ok: false,
            error: name === "AbortError" || name === "TimeoutError" || name === "TypeError" ? name : "other" });
        });
      return response;
    };
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url) !== "/events") return;
        let late: MessageEvent[] | undefined;
        this.addEventListener("message", event => {
          if (!late && (win.snapshotDelivered || JSON.parse(event.data).type !== "snapshot")) return;
          event.stopImmediatePropagation();
          if (late) return void late.push(event);
          late = [event];
          setTimeout(() => {
            win.snapshotDelivered = true;
            for (const frame of late!.splice(0)) this.onmessage?.(frame);
            late = undefined;
          }, 300);
        });
      }
    };
  });
  const config = (url: URL) => url.pathname === "/api/voice/config";
  const installed = Promise.withResolvers<void>();
  const paused = Promise.withResolvers<void>();
  let first = true;
  let pausing = false;
  await page.route(config, async route => {
    const origin = route.request().headers()["x-e2e-time-origin"];
    const kind = pausing || origin === undefined ? "fallback" : first ? "install" : "hold";
    if (kind === "fallback") return route.fallback();
    trail.mark(`route: ${kind} probe intercepted`);
    if (first) {
      first = false;
      // Outlast the overlay's 500 ms probe deadline before installing, as slow CI runners did,
      // then install while still holding the probe rather than after a poll.
      await new Promise(resolve => setTimeout(resolve, 600));
      trail.mark("clock: install started");
      await page.clock.install({ time: new Date(Number(origin)) });
      trail.mark("clock: installed");
      installed.resolve();
    } else await paused.promise;
    trail.mark(`route: ${kind} continue called`);
    await route.continue().then(() => trail.mark(`route: ${kind} continued`), () => trail.mark(`route: ${kind} continue failed`));
  });
  trail.mark("page: reload started");
  await page.reload();
  trail.mark("page: reload returned");
  await installed.promise;
  // The overlay's probe completed across the install: it was read earlier than it was sent.
  await expect.poll(() => page.evaluate(() => (window as LateSnapshot).clockProbes?.[0]?.received)).toBeDefined();
  const [probe] = await page.evaluate(() => (window as LateSnapshot).clockProbes!);
  expect(probe.ok, "clock probe should succeed; see playback-clock-probe on failure").toBe(true);
  expect(probe.received).toBeLessThan(probe.sent);
  trail.mark("clock: pause started");
  await page.clock.pauseAt(new Date());
  pausing = true;
  paused.resolve();
  acrossProbe.delete(testInfo);
  await page.unroute(config);
  await expect(page.getByRole("navigation", { name: "The Line" })).toBeVisible();
}

type HeldSnapshot = Window & { releaseSnapshot?(): void; snapshotReleased?: boolean };

// Hold the first `/events` snapshot of the next load until the test releases it.
async function holdFirstSnapshot(page: Page) {
  await page.addInitScript(() => {
    const win = window as HeldSnapshot;
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url) !== "/events") return;
        let held: MessageEvent[] | undefined;
        this.addEventListener("message", event => {
          if (win.snapshotReleased) return;
          event.stopImmediatePropagation();
          if (held) return void held.push(event);
          held = [event];
          win.releaseSnapshot = () => {
            win.snapshotReleased = true;
            for (const frame of held!.splice(0)) this.onmessage?.(frame);
          };
        });
      }
    };
  });
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!(window as HeldSnapshot).releaseSnapshot)).toBe(true);
}

// `pausePlaybackClock` also lands on the stream's own handshake: the page opens `/events` at its
// real age, and on a loaded runner the snapshot can be read just after the clock is installed,
// when `performance` has restarted near zero. Reproduce that every time: reload holding the
// snapshot, install the clock, and only then deliver it, so it is read earlier than the
// connection opened.
async function pausePlaybackClockAcrossSnapshot(page: Page) {
  await holdFirstSnapshot(page);
  const { origin, age } = await page.evaluate(() => ({ origin: performance.timeOrigin, age: performance.now() }));
  await page.clock.install({ time: new Date(origin) });
  const read = await page.evaluate(() => {
    (window as HeldSnapshot).releaseSnapshot!();
    return performance.now();
  });
  // The snapshot was read on the restarted clock, earlier than the connection opened.
  expect(read).toBeLessThan(age);
  await page.clock.pauseAt(new Date());
  await expect(page.getByRole("navigation", { name: "The Line" })).toBeVisible();
}

// The overlay's clock probes also run on the paused clock: `performance.now()` is held while the
// daemon's time moves on, so a probe reads the same time when sent and when answered, yet the
// daemon stamped it later. Reproduce that every time: reload holding the snapshot, pause the
// clock, release the snapshot so the overlay probes at once, and hold each probe 600 ms before
// it reaches the daemon.
async function pausePlaybackClockBeforeProbe(page: Page) {
  await holdFirstSnapshot(page);
  await page.route(url => url.pathname === "/api/voice/config", async route => {
    if (route.request().method() !== "HEAD") return route.fallback();
    // Answer late but inside the overlay probe's 500 ms abort, so the daemon stamps the probe after the paused
    // page clock stopped and the guard has to drop it. A longer hold would only abort the probe.
    await new Promise(resolve => setTimeout(resolve, 300));
    await route.continue().catch(() => {});
  });
  await page.clock.install({ time: new Date(await page.evaluate(() => performance.timeOrigin)) });
  await page.clock.pauseAt(new Date());
  await page.evaluate(() => (window as HeldSnapshot).releaseSnapshot!());
  await expect(page.getByRole("navigation", { name: "The Line" })).toBeVisible();
}

const playbackWait = "**/api/voice/mute?whileSpeaking=*";

test("speaker overlay waits for the reconnect snapshot before showing a speaker", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const finch = await runningAgent(page, daemon, "Finch");
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    await postReport(daemon, wren, "Preview status");
    await expect(overlay.locator("strong")).toHaveText("Wren");
    await page.evaluate(() => {
      const stream = (window as HeldPlaybackEvents).playbackStream;
      stream.close();
      stream.dispatchEvent(new Event("error"));
    });
    await expect(page.locator(".pulse")).toHaveClass(/is-down/);
    await expect(overlay).toHaveCount(0);
    await speaker.end();
    // Opening the transport alone must not remount Wren from the previous connection.
    await page.evaluate(() => (window as HeldPlaybackEvents).playbackStream.dispatchEvent(new Event("open")));
    await expect(page.locator(".pulse")).not.toHaveClass(/is-down/);
    expect(await overlay.count()).toBe(0);

    // The actual reconnect snapshot should identify the new speaker.
    await postReport(daemon, finch, "Release status");
    await expect.poll(() => speaker.playing).toBe(true);
    await page.evaluate(() => {
      const stream = (window as HeldPlaybackEvents).playbackStream;
      const replacement = new EventSource("/events");
      replacement.onmessage = event => {
        if (JSON.parse(event.data).type !== "snapshot") return;
        replacement.close();
        stream.onmessage?.(event);
      };
    });
    await expect(overlay.locator("strong")).toHaveText("Finch");
  });
});

async function waitForCaptionTimings(daemon: DaemonHandle) {
  await expect.poll(async () => {
    const { state } = await api<{ state: VoiceState }>(daemon, "/api/voice/mute");
    return state.speech.overlay?.current?.caption?.wordStartsMs?.length ?? 0;
  }, { timeout: 2500, intervals: [10, 25] }).toBeGreaterThan(1);
}

// The overlay calibrates its clock offset from the stream handshake. A handshake wider than 100 ms
// (the daemon's stamp is read over a round trip of that length) leaves the offset uncertain, so the
// overlay starts a short chain of HEAD probes with a 100 ms pause between them. Pause the page clock
// while one is in flight and the chain continues on the paused clock: its pause becomes a fake timer
// that only the test's first `runFor` fires, so the next probe is sent and answered on a clock that
// has fallen behind the daemon by however long the runner took to get there. That probe is accepted,
// pulls the offset low by the lag, and the speaker's fade deadline then lands in the past, so the
// pill is removed the moment its stop arrives. On a slow runner the handshake is wide and the first
// probe straddles the install, so this failed in CI and passed on a quick machine.
//
// Leave the handshake as the runner makes it, and pause only once calibration is done or was never
// needed. The first probe is sent in the same commit that shows the session count, so by then the
// chain has either started or been skipped. A handshake this helper measured over 98 ms is always
// wider than the overlay's 100 ms (its own reading starts earlier and ends later), so the chain must
// have started and the helper keeps waiting for it. Then the chain must have finished: none in
// flight and none started across a window longer than the pause between probes.
//
// These numbers restate the overlay's own rules, which this spec cannot import. Change them with the
// product: `VoiceCardClock.observe` in src/web/lib/voice-card-clock.ts calls an offset uncertain
// when `upper - lower > 100`, with `lower = sent - stamp - 1` and `upper = received - stamp + 1`,
// so a round trip over 98 ms is uncertain. `useOverlayOffset` in src/web/components/SpeakerOverlay.tsx
// passes the delays `[0, 100]` to `refineVoiceCardClock`, so a probe follows the first after 100 ms.
const OVERLAY_UNCERTAIN_OFFSET_MS = 100;
const OVERLAY_INTERVAL_SLACK_MS = 2;
const OVERLAY_PROBE_HANDSHAKE_MS = OVERLAY_UNCERTAIN_OFFSET_MS - OVERLAY_INTERVAL_SLACK_MS;
const OVERLAY_PROBE_PAUSE_MS = 100;
// Longer than the pause between probes, with room for a busy runner's timer to fire.
const OVERLAY_PROBE_QUIET_MS = OVERLAY_PROBE_PAUSE_MS + 150;

async function settleClockProbes(page: Page) {
  await expect(page.getByRole("navigation", { name: "The Line" }).getByRole("button", { name: /^Working, 1 session/ })).toBeVisible();
  const read = () => page.evaluate(() => ({ ...(window as HeldPlaybackEvents).headProbes!, handshakeMs: (window as HeldPlaybackEvents).handshakeMs }));
  await expect.poll(async () => {
    const before = await read();
    if (before.handshakeMs === undefined || (before.handshakeMs > OVERLAY_PROBE_HANDSHAKE_MS && before.started === 0)) return false;
    if (before.inFlight > 0) return false;
    await page.evaluate(ms => new Promise<void>(resolve => setTimeout(resolve, ms)), OVERLAY_PROBE_QUIET_MS);
    const after = await read();
    return after.inFlight === 0 && after.started === before.started;
  }, { message: "the overlay's clock calibration should finish, or be skipped, before the page clock is paused. If the overlay's uncertainty threshold or probe delays in useOverlayOffset or VoiceCardClock changed, update the OVERLAY_* constants above." }).toBe(true);
}

async function pausePlaybackClockSettled(page: Page) {
  await settleClockProbes(page);
  await pausePlaybackClock(page);
}

// The daemon keeps running while the browser clock is paused. Account for
// that gap before simulating transit from a freshly sampled stop.
async function delayStopResponse(page: Page, transitMs: number) {
  const pausedAt = await page.evaluate(() => Date.now());
  await page.clock.runFor(Math.max(0, Date.now() - pausedAt + transitMs));
}

async function readInitialProgress(page: Page) {
  const response = page.waitForResponse("**/api/voice/mute");
  await page.clock.runFor(200);
  const { state } = await (await response).json() as { state: VoiceState };
  expect(state.speech.overlay?.current?.caption).toBeDefined();
  return state;
}

for (const source of ["progress read", "playback wait"]) {
  test(`speaker overlay applies the ${source} caption opt-in before the settings stream arrives`, async ({ dashboard: page, daemon }) => {
    await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
      const waiting = source === "playback wait";
      if (!waiting) await page.route(playbackWait, route => route.abort());
      const overlay = page.getByRole("complementary", { name: "Current speaker" });
      const line = overlay.locator("p");
      await pausePlaybackClockAcrossProbe(page);
      await page.evaluate(() => { (window as HeldPlaybackEvents).holdOptIn = true; });
      const request = page.waitForRequest(playbackWait);
      await postReport(daemon, wren, "Preview status");
      await expect(overlay).toHaveText("Wren");
      await request;
      if (waiting) {
        // Exhaust the ordinary progress read before the wait confirms the change.
        const first = page.waitForResponse("**/api/voice/mute");
        await page.clock.runFor(200);
        const { state } = await (await first).json() as { state: VoiceState };
        expect(state.speech.overlay?.current?.caption).toBeUndefined();
      }
      const before = (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state.speech;
      expect(before.overlay?.captions).toBe(false);
      const response = page.waitForResponse(waiting ? playbackWait : "**/api/voice/mute", { timeout: 4000 });
      await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: true } }, "PUT");
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseOptIn)).toBe(true);
      await waitForCaptionTimings(daemon);
      if (!waiting) await page.clock.runFor(200);
      const { state } = await (await response).json() as { state: VoiceState };
      expect(state.speech.overlaySettingsRevision).toBeGreaterThan(before.overlaySettingsRevision!);
      expect(state.speech.overlay?.playbackRevision).toBe(before.overlay?.playbackRevision);
      expect(state.speech.overlay?.current?.caption?.jobId).toBe(before.overlay!.current!.jobId);
      // The settings wake can precede alignment. The progress read can
      // then deliver the same playing part's timings with SSE still held.
      const caption = state.speech.overlay!.current!.caption!;
      if (!caption.wordStartsMs?.length) expect(caption.pcmStartsMs?.[0]).toBe(200);
      expect(caption.text).toContain("I published “Preview");
      await page.clock.runFor(200);
      await expect(line).toHaveText(/^I\b/, { timeout: 1500 });
      await page.clock.runFor(250);
      await expect(line).toContainText("I published");
      await expect(line).not.toContainText("Every check passed");
      expect(speaker.playing).toBe(true);
      await capture(overlay, waiting ? "wait-opt-in" : "progress-opt-in");
      const visible = await line.innerText();
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseOptIn!());
      await expect(line).toHaveText(visible);
      await speaker.end("finished");
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseStop)).toBe(true);
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
      await expect(line).toHaveText(caption.text, { timeout: 2000 });
    }, false);
  });
}

test("speaker overlay keeps tracking playback when a stale off frame follows HTTP re-enable", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const line = overlay.locator("p");
    const set = (speakerOverlay: boolean) => api(daemon, "/api/voice/config", { spokenReplies: { speakerOverlay } }, "PUT");
    await pausePlaybackClock(page);
    const release = await delayPlaybackWait(page);
    try {
      const waiting = page.waitForRequest(playbackWait);
      await postReport(daemon, wren, "Preview status");
      await expect(line).toHaveText("I");
      const revision = new URL((await waiting).url()).searchParams.get("whileSpeaking");
      await page.evaluate(() => { (window as HeldPlaybackEvents).holdOptIn = true; });
      await set(false);
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseDisabled)).toBe(true);
      const off = (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state.speech;
      expect(off.overlay).toBeUndefined();
      await set(true);
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseOptIn)).toBe(true);
      const restored = (await readInitialProgress(page)).speech;
      expect(restored.overlaySettingsRevision).toBeGreaterThan(off.overlaySettingsRevision!);
      expect(String(restored.overlay!.playbackRevision)).toBe(revision);
      const caption = restored.overlay!.current!.caption!;

      // Only the older off event reaches the dashboard. The HTTP read owns
      // the newer setting and the wait for this part must still be live.
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseDisabled!());
      await page.clock.runFor(450);
      await expect(overlay.locator("strong")).toHaveText("Wren", { timeout: 1500 });
      await expect(line).toContainText("I published");
      await expect(overlay).toHaveCSS("animation-name", "none");
      await capture(overlay, "overlay-restored-before-stream");
      await speaker.end("finished");
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseStop)).toBe(true);
      const response = page.waitForResponse(playbackWait, { timeout: 4000 });
      release();
      const { state } = await (await response).json() as { state: VoiceState };
      expect(state.speech.overlay?.stoppedPart).toEqual({ jobId: caption.jobId, part: caption.part, completed: true });
      await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
      await expect(line).toHaveText(caption.text);
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseOptIn!());
      await page.clock.runFor(1000);
      await expect(overlay).toHaveCount(0);
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
      await expect(overlay).toHaveCount(0);
    } finally { release(); }
  });
});

test("speaker overlay ignores a late HTTP caption opt-in after a newer opt-out", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const set = (liveCaptions: boolean) => api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions } }, "PUT");
    await pausePlaybackClock(page);
    const sampled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(playbackWait, async route => {
      const response = await route.fetch();
      sampled.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await postReport(daemon, wren, "Preview status");
    await expect(overlay).toHaveText("Wren");
    const progress = page.waitForResponse("**/api/voice/mute");
    await page.clock.runFor(200);
    await progress;
    try {
      await set(true);
      await sampled.promise;
      await page.clock.runFor(200);
      await expect(overlay.locator("p")).toHaveText(/^I\b/);
      await set(false);
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseDisabled)).toBe(true);
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseDisabled!());
      await expect(overlay).toHaveText("Wren");
      const latest = (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state.speech;
      const delayed = page.waitForResponse(playbackWait);
      release.resolve();
      const { state } = await (await delayed).json() as { state: VoiceState };
      expect(state.speech.overlay?.captions).toBe(true);
      expect(state.speech.overlaySettingsRevision).toBeLessThan(latest.overlaySettingsRevision!);
      expect(state.speech.overlay?.playbackRevision).toBe(latest.overlay?.playbackRevision);
      await page.clock.runFor(100);
      await expect(overlay).toHaveText("Wren");
      await page.clock.runFor(750);
      await expect(overlay).toHaveText("Wren");
      await expect(overlay.locator("p")).toHaveCount(0);
      expect(speaker.playing).toBe(true);
      await capture(overlay, "ignored-stale-opt-in");
    } finally { release.resolve(); }
  }, false);
});

for (const setting of ["liveCaptions", "speakerOverlay"] as const) {
  for (const source of ["progress read", "playback wait"] as const) testDisplayOptOut(setting, source);
}

function testDisplayOptOut(setting: "liveCaptions" | "speakerOverlay", source: "progress read" | "playback wait") {
  test(`speaker overlay applies the ${source} opt-out for ${setting} before the settings stream arrives`, async ({ dashboard: page, daemon }) => {
    await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
      const waiting = source === "playback wait";
      if (!waiting) await page.route(playbackWait, route => route.abort());
      const overlay = page.getByRole("complementary", { name: "Current speaker" });
      const line = overlay.locator("p");
      const hidden = setting === "liveCaptions" ? line : overlay;
      const set = (enabled: boolean) => api(daemon, "/api/voice/config", { spokenReplies: { [setting]: enabled } }, "PUT");
      await pausePlaybackClock(page);
      await postReport(daemon, wren, "Preview status");
      await expect(line).toHaveText("I");
      const initial = waiting ? await readInitialProgress(page) : (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state;
      const before = initial.speech;
      const response = page.waitForResponse(waiting ? playbackWait : "**/api/voice/mute");
      await set(false);
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseDisabled)).toBe(true);
      if (!waiting) {
        await expect(line).toHaveText("I");
        await page.clock.runFor(200);
      }
      const { state } = await (await response).json() as { state: VoiceState };
      expect(state.speech.job?.id).toBe(before.job?.id);
      expect(state.speech.overlaySettingsRevision).toBeGreaterThan(before.overlaySettingsRevision!);
      if (setting === "liveCaptions") {
        expect(state.speech.overlay?.playbackRevision).toBe(before.overlay?.playbackRevision);
        expect(state.speech.overlay?.captions).toBe(false);
      } else expect(state.speech.overlay).toBeUndefined();
      await expect(hidden).toHaveCount(0, { timeout: 1500 });

      // A stale enabled frame must not undo the opt-out or restart the reveal.
      await page.evaluate(() => (window as HeldPlaybackEvents).replayActive!());
      await page.clock.runFor(850);
      await expect(hidden).toHaveCount(0);
      if (setting === "liveCaptions") await expect(overlay).toHaveText("Wren");
      expect(speaker.playing).toBe(true);
      if (process.env.MC_E2E_EVIDENCE) {
        const dir = artifactsDir("voice-spoken-announcements");
        mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: dir + (waiting ? "wait-off-" : "http-off-") + setting + ".png",
          clip: { x: page.viewportSize()!.width - 640, y: 0, width: 640, height: 300 } });
      }
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseDisabled!());
      await expect(hidden).toHaveCount(0);
      await set(true);
      await expect(overlay.locator("strong")).toHaveText("Wren");
      // On again, the reveal resumes at the playback position rather than restarting at "I". The
      // position comes from the daemon, whose clock keeps running while this page's is paused, so on
      // a slow host the next evenly paced word may already be due as well.
      await expect(line).toHaveText(/^I published “Preview( status”)?$/);
    });
  });
}

test("speaker overlay renews a delayed settings wait after the stream and progress read catch up", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const release = Promise.withResolvers<void>();
    await pausePlaybackClockSettled(page);
    await page.route(playbackWait, async route => {
      const response = await route.fetch();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      const waiting = page.waitForRequest(playbackWait);
      await postReport(daemon, wren, "Preview status");
      await expect(overlay).toHaveText("Wren");
      const request = await waiting;
      const first = page.waitForResponse("**/api/voice/mute");
      await page.clock.runFor(200);
      await (await first).finished();
      await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: true } }, "PUT");
      const progress = await readInitialProgress(page);
      await expect(overlay.locator("p")).toHaveText(/^I\b/);
      const part = progress.speech.overlay!.current!.caption!;
      // Time in transit for the renewed response must count toward the fade.
      await page.route(playbackWait, async route => {
        const response = await route.fetch();
        await delayStopResponse(page, 350);
        await route.fulfill({ response });
      }, { times: 1 });
      const renewed = page.waitForRequest(playbackWait, { timeout: 3000 });
      release.resolve();
      expect((await renewed).url()).toBe(request.url());
      const settings = await (await request.response())!.json();
      expect(settings.state.speech.overlaySettingsRevision).toBe(progress.speech.overlaySettingsRevision);
      expect(settings.waitReason).toBe("settings");

      const finish = page.waitForResponse(playbackWait);
      await speaker.end("finished");
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseStop)).toBe(true);
      const stop = await (await finish).json();
      expect(stop.waitReason).toBe("playback");
      expect(stop.state.speech.overlay.stoppedPart).toEqual({ jobId: part.jobId, part: part.part, completed: true });
      await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
      await expect(overlay.locator("p")).toHaveText(part.text);
      await capture(overlay, "renewed-wait-finish");
      const delay = await overlay.evaluate(el => parseFloat(getComputedStyle(el).animationDelay) * 1000);
      expect(delay).toBeLessThan(800);
      if (process.env.MC_E2E_EVIDENCE) console.log("Renewed wait with stream stop held", {
        settingsRevision: progress.speech.overlaySettingsRevision, reason: settings.waitReason,
        renewedReason: stop.waitReason, remainingHoldMs: delay, removalMs: Math.ceil(delay + 200),
      });
      await page.clock.runFor(Math.ceil(delay + 200) - 1);
      await expect(overlay.locator("strong")).toHaveText("Wren");
      await page.clock.runFor(1);
      await expect(overlay).toHaveCount(0);
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
      await expect(overlay).toHaveCount(0);
    } finally { release.resolve(); }
  }, false);
});

for (const arrival of ["before", "during"] as const) {
  test(`speaker overlay renews a stale off response when the wait arrives ${arrival} opt-out`, async ({ dashboard: page, daemon }) => {
    await checkStaleOffResponse(page, daemon, arrival);
  });
}

async function checkStaleOffResponse(page: Page, daemon: DaemonHandle, arrival: "before" | "during") {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const set = (speakerOverlay: boolean) => api(daemon, "/api/voice/config", { spokenReplies: { speakerOverlay } }, "PUT");
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<APIResponse>();
    const send = Promise.withResolvers<void>();
    await pausePlaybackClockSettled(page);
    await page.route(playbackWait, async route => {
      if (arrival === "during") await send.promise;
      const response = await route.fetch();
      held.resolve(response);
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    try {
      const waiting = page.waitForRequest(playbackWait);
      await postReport(daemon, wren, "Preview status");
      await expect(overlay.locator("p")).toHaveText("I");
      const request = await waiting;
      await page.evaluate(() => { (window as HeldPlaybackEvents).holdOptIn = true; });
      await set(false);
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseDisabled)).toBe(true);
      send.resolve();
      const off = await (await held.promise).json();
      expect(off.state.speech.overlay).toBeUndefined();
      await set(true);
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseOptIn)).toBe(true);
      const restored = (await readInitialProgress(page)).speech;
      expect(restored.overlaySettingsRevision).toBeGreaterThan(off.state.speech.overlaySettingsRevision);
      expect(String(restored.overlay!.playbackRevision)).toBe(new URL(request.url()).searchParams.get("whileSpeaking"));
      const part = restored.overlay!.current!.caption!;

      // Both settings events are still held. Only the progress read knows
      // the overlay is back on when the old, empty response arrives.
      await page.route(playbackWait, async route => {
        const response = await route.fetch();
        await delayStopResponse(page, 350);
        await route.fulfill({ response });
      }, { times: 1 });
      const renewed = page.waitForRequest(playbackWait, { timeout: 3000 });
      release.resolve();
      expect((await renewed).url()).toBe(request.url());
      expect(off.waitReason).toBe("settings");
      await page.clock.runFor(450);
      await expect(overlay.locator("strong")).toHaveText("Wren");
      await expect(overlay.locator("p")).toContainText("I published");
      const finish = page.waitForResponse(playbackWait);
      await speaker.end("finished");
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseStop)).toBe(true);
      const stop = await (await finish).json();
      expect(stop.waitReason).toBe("playback");
      expect(stop.state.speech.overlay.stoppedPart).toEqual({ jobId: part.jobId, part: part.part, completed: true });
      await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
      await expect(overlay.locator("p")).toHaveText(part.text);
      await capture(overlay, "renewed-after-stale-off-" + arrival);
      const delay = await overlay.evaluate(el => parseFloat(getComputedStyle(el).animationDelay) * 1000);
      expect(delay).toBeLessThan(800);
      if (process.env.MC_E2E_EVIDENCE) console.log("Settings and stop events held", {
        waitArrival: arrival, offReason: off.waitReason,
        disabledRevision: off.state.speech.overlaySettingsRevision, restoredRevision: restored.overlaySettingsRevision,
        playbackRevision: restored.overlay!.playbackRevision, renewedReason: stop.waitReason, removalMs: Math.ceil(delay + 200),
      });
      await page.clock.runFor(Math.ceil(delay + 200) - 1);
      await expect(overlay.locator("strong")).toHaveText("Wren");
      await page.clock.runFor(1);
      await expect(overlay).toHaveCount(0);
      await page.evaluate(() => {
        const win = window as HeldPlaybackEvents;
        win.releaseDisabled!();
        win.releaseOptIn!();
        win.releaseStop!();
      });
      await expect(overlay).toHaveCount(0);
    } finally {
      send.resolve();
      release.resolve();
    }
  });
}

test("speaker overlay does not poll after a playback wait timeout with newer settings", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async wren => {
    await pausePlaybackClock(page);
    const timeout = Promise.withResolvers<VoiceState>();
    let waits = 0;
    await page.route(playbackWait, async route => {
      if (++waits > 1) return route.abort();
      // Simulate a request accepted after the toggle, with no subsequent change.
      await route.fulfill({ json: { state: await timeout.promise, waitReason: "timeout" } });
    });
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    await postReport(daemon, wren, "Preview status");
    await expect(overlay).toHaveText("Wren");
    await expect.poll(() => waits).toBe(1);
    await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: true } }, "PUT");
    const progress = await readInitialProgress(page);
    // Only the browser clock is paused. The daemon may already have reached the second word.
    await expect(overlay.locator("p")).toHaveText(/^I\b/);
    const response = page.waitForResponse(playbackWait);
    timeout.resolve(progress);
    await (await response).finished();
    await page.clock.runFor(850);
    await expect(overlay.locator("p")).toContainText("I published “Preview");
    expect(waits).toBe(1);
  }, false);
});

test("speaker overlay completes the caption and fades on the playback wait before the finish stream arrives", async ({ dashboard: page, daemon }) => {
  await checkPlaybackWaitFinish(page, daemon, false);
});

test("speaker overlay retries a failed playback wait after progress succeeds and keeps the original fade deadline", async ({ dashboard: page, daemon }) => {
  await checkPlaybackWaitFinish(page, daemon, true);
});

test("speaker overlay fades on the playback wait when the stream snapshot was read across the clock install", async ({ dashboard: page, daemon }) => {
  await checkPlaybackWaitFinish(page, daemon, false, { pause: pausePlaybackClockAcrossSnapshot, label: "wait-finished-across-snapshot",
    // The handshake gave no sample, so the hold runs from receipt and the 400 ms of transit is not deducted.
    expectDelay: delay => expect(delay).toBe(SPEAKER_HOLD_MS) });
});

test("speaker overlay fades on the playback wait when its clock probes were stamped late on the paused clock", async ({ dashboard: page, daemon }) => {
  await checkPlaybackWaitFinish(page, daemon, false, { pause: pausePlaybackClockBeforeProbe, label: "wait-finished-late-probe",
    // Only the late probes are dropped. The handshake sample still calibrates, by however much transit the
    // runner's timing lets it deduct, so the fade is under way with hold left, never already expired.
    expectDelay: delay => {
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBeLessThanOrEqual(SPEAKER_HOLD_MS);
    } });
});

// Each scenario states how it pauses the clock and what hold the fade is left with once the stop arrives.
type FinishScenario = { pause: (page: Page) => Promise<void>; label: string; expectDelay: (delay: number) => void };
const calibratedFinish: FinishScenario = { pause: pausePlaybackClockSettled, label: "wait-finished",
  expectDelay: delay => expect(delay).toBeLessThan(500) };

async function checkPlaybackWaitFinish(page: Page, daemon: DaemonHandle, failFirst: boolean, scenario = calibratedFinish) {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const line = overlay.locator("p");
    await scenario.pause(page);
    const fail = Promise.withResolvers<void>();
    let waits = 0;
    await page.route(playbackWait, async route => {
      if (++waits === 1 && failFirst) {
        await fail.promise;
        return route.fulfill({ status: 503 });
      }
      // Transit time for the successful response must come out of the hold.
      const response = await route.fetch();
      await delayStopResponse(page, 400);
      await route.fulfill({ response });
    });
    const waiting = page.waitForRequest(playbackWait);
    await postReport(daemon, wren, "Preview status");
    await expect(line).toHaveText("I");
    const initial = await waiting;
    const active = (await readInitialProgress(page)).speech.overlay!;
    const part = active.current!.caption!;
    if (failFirst) {
      const retry = page.waitForRequest(playbackWait, { timeout: 3000 });
      fail.resolve();
      expect((await initial.response())!.status()).toBe(503);
      expect((await retry).url()).toBe(initial.url());
      expect(new URL(initial.url()).searchParams.get("whileSpeaking")).toBe(String(active.playbackRevision));
      expect(speaker.playing).toBe(true);
    }
    const response = page.waitForResponse(playbackWait);
    await speaker.end("finished");
    const { state } = await (await response).json() as { state: VoiceState };
    const stop = state.speech.overlay!;
    expect(stop.stoppedPart).toEqual({ jobId: part.jobId, part: part.part, completed: true });
    expect(stop.stoppedAt).toBeGreaterThanOrEqual(part.startedAt);
    await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseStop)).toBe(true);
    await expect(line).toHaveText(part.text, { timeout: 1500 });
    await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
    const delay = await overlay.evaluate(el => parseFloat(getComputedStyle(el).animationDelay) * 1000);
    scenario.expectDelay(delay);
    await capture(overlay, failFirst ? "wait-retry-finished" : scenario.label);
    await page.clock.runFor(Math.ceil(delay + 200) - 1);
    await expect(line).toHaveText(part.text);
    await page.clock.runFor(1);
    await expect(overlay).toHaveCount(0);
    expect(waits).toBe(failFirst ? 2 : 1);
    if (failFirst && process.env.MC_E2E_EVIDENCE) console.log("Wait recovery with stop stream held", {
      playbackRevision: active.playbackRevision, waits, remainingHoldMs: delay, removalMs: Math.ceil(delay + 200),
    });
    await page.clock.runFor(1001);
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
    await expect(overlay).toHaveCount(0);
  });
}

async function delayPlaybackWait(page: Page) {
  const release = Promise.withResolvers<void>();
  await page.route(playbackWait, async route => {
    await release.promise;
    await route.continue();
  }, { times: 1 });
  return release.resolve;
}

for (const modeEvent of ["held", "delivered", "open wait"]) {
  const timing = modeEvent === "open wait" ? "an open wait" : "the mode event " + modeEvent;
  test(`speaker overlay accepts a stopped part after leaving push-to-talk with ${timing}`, async ({ dashboard: page, daemon }) => {
    await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
      const overlay = page.getByRole("complementary", { name: "Current speaker" });
      const line = overlay.locator("p");
      await pausePlaybackClockAcrossProbe(page);
      const release = modeEvent === "open wait" ? undefined : await delayPlaybackWait(page);
      const request = page.waitForRequest(playbackWait);
      await postReport(daemon, wren, "Preview status");
      await expect(line).toHaveText("I");
      const revision = new URL((await request).url()).searchParams.get("whileSpeaking");
      const initial = await readInitialProgress(page);
      const active = initial.speech.overlay!;
      const part = active.current!.caption!;
      expect(initial.pushToTalkSession).toBeTruthy();
      expect(initial.modeVersion?.source).toBeTruthy();
      expect(revision).toBe(String(active.playbackRevision));

      const response = page.waitForResponse(playbackWait, { timeout: 5000 });
      await api(daemon, "/api/voice/config", { listeningMode: "always-on" }, "PUT");
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseMode)).toBe(true);
      if (modeEvent !== "held") await page.evaluate(() => (window as HeldPlaybackEvents).releaseMode!());
      await speaker.end("finished");
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseStop)).toBe(true);
      if (release) {
        await expect(line).toHaveText("I");
        release();
      }
      const { state } = await (await response).json() as { state: VoiceState };
      expect(state.pushToTalkSession).toBeUndefined();
      expect(state.modeVersion?.source).toBe(initial.modeVersion!.source);
      const stop = state.speech.overlay!;
      expect(stop.playbackRevision).toBeGreaterThan(active.playbackRevision);
      expect(stop.stoppedPart).toEqual({ jobId: part.jobId, part: part.part, completed: true });
      await expect(overlay).toHaveCSS("animation-name", "speaker-fade", { timeout: 1500 });
      await expect(line).toHaveText(part.text);
      const delay = await overlay.evaluate(el => parseFloat(getComputedStyle(el).animationDelay) * 1000);
      await capture(overlay, "wait-mode-" + modeEvent);
      await page.clock.runFor(Math.ceil(delay + 200) - 1);
      await expect(line).toHaveText(part.text);
      await page.clock.runFor(1);
      await expect(overlay).toHaveCount(0);
      if (process.env.MC_E2E_EVIDENCE) {
        console.log("Playback wait after switching to always-on", { modeEvent, stopEvent: "held",
          from: active.playbackRevision, to: stop.playbackRevision, removedAfterWaitMs: Math.ceil(delay + 200) });
      }
      if (modeEvent === "held") await page.evaluate(() => (window as HeldPlaybackEvents).releaseMode!());
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
      await expect(overlay).toHaveCount(0);
    });
  });
}

test("speaker overlay ignores a newer playback wait revision from another daemon", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    await pausePlaybackClock(page);
    // Change only the daemon identity on a matching, higher-revision stop.
    await page.route(playbackWait, async route => {
      const response = await route.fetch();
      const { state } = await response.json() as { state: VoiceState };
      state.modeVersion!.source = "other-daemon";
      await route.fulfill({ response, json: { state } });
    });
    await postReport(daemon, wren, "Preview status");
    await expect(overlay.locator("p")).toHaveText("I");
    const initial = await readInitialProgress(page);
    const response = page.waitForResponse(playbackWait);
    await speaker.end("finished");
    const { state } = await (await response).json() as { state: VoiceState };
    expect(state.modeVersion?.source).not.toBe(initial.modeVersion?.source);
    expect(state.speech.overlay!.playbackRevision).toBeGreaterThan(initial.speech.overlay!.playbackRevision);
    await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseStop)).toBe(true);
    await page.clock.runFor(1001);
    await expect(overlay.locator("strong")).toHaveText("Wren");
    await expect(overlay).toHaveCSS("animation-name", "none");
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
    await page.clock.runFor(1001);
    await expect(overlay).toHaveCount(0);
  });
});

async function heldHandoff(page: Page, daemon: DaemonHandle, wren: Session, speaker: Awaited<ReturnType<typeof beSpeaker>>,
  scenario: "playing" | "finished" | "opt-out" | "captions-off-held" | "captions-off-delivered" | "restore", source: "progress" | "wait" = "progress") {
  // Let only one HTTP path see the handoff. Hold Wren's wait before it
  // reaches the daemon so it samples Finch's playback on arrival.
  const release = source === "wait" ? await delayPlaybackWait(page) : undefined;
  if (!release) await page.route(playbackWait, route => route.abort());
  const finch = await runningAgent(page, daemon, "Finch");
  const overlay = page.getByRole("complementary", { name: "Current speaker" });
  const line = overlay.locator("p");
  await pausePlaybackClock(page);
  const request = source === "wait" ? page.waitForRequest(playbackWait) : undefined;
  await postReport(daemon, wren, "Original report");
  await expect(overlay.locator("strong")).toHaveText("Wren");
  await expect(line).toHaveText("I");
  const revision = request && new URL((await request).url()).searchParams.get("whileSpeaking");
  if (request) {
    const initial = (await readInitialProgress(page)).speech.overlay!;
    expect(initial.current?.name).toBe("Wren");
    expect(revision).toBe(String(initial.playbackRevision));
  }
  const captionsOff = scenario === "captions-off-held" || scenario === "captions-off-delivered";
  if (captionsOff || scenario === "restore") {
    await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: false } }, "PUT");
    await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseDisabled)).toBe(true);
  }
  await speaker.end();
  if (scenario === "opt-out") {
    // Hold the real preference change between speakers. The next HTTP sample
    // has captions again, before the browser receives either setting change.
    await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: false } }, "PUT");
    await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseOptOut)).toBe(true);
    await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: true } }, "PUT");
  }
  await postReport(daemon, finch, "Fresh report");
  await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseStart), { intervals: [10] }).toBe(true);
  let finchJob: string | undefined;
  if (scenario === "finished" || captionsOff) {
    const { state } = await api<{ state: VoiceState }>(daemon, "/api/voice/mute");
    expect(state.speech.overlay?.current?.name).toBe("Finch");
    finchJob = state.speech.overlay!.current!.jobId;
    await speaker.end();
    await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseNextStop)).toBe(true);
  }
  await expect(overlay.locator("strong")).toHaveText("Wren");
  if (scenario === "captions-off-delivered") {
    // Deliver just the opt-out before the outstanding wait reaches the daemon.
    // The displayed name must still be tied to Wren's part after its text clears.
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseDisabled!());
    await expect(overlay).toHaveText("Wren");
    await capture(overlay, "wait-hidden-wren");
  }
  const response = page.waitForResponse(request ? playbackWait : "**/api/voice/mute", { timeout: 5000 });
  // Keep Finch's wait from supplying the missing words in the opt-in case.
  if (scenario === "restore") await page.route(playbackWait, route => route.abort());
  if (release) release();
  else await page.clock.runFor(200);
  const { state } = await (await response).json() as { state: VoiceState };
  if (request) expect(state.speech.overlay?.playbackRevision).toBeGreaterThan(Number(revision));
  return { overlay, line, progress: state.speech.overlay!, finchJob };
}

test("speaker overlay tracks a call-sign-only handoff and stop with captions off from the start", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const finch = await runningAgent(page, daemon, "Finch");
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    await pausePlaybackClock(page);
    const release = await delayPlaybackWait(page);
    await postReport(daemon, wren, "Original report");
    await expect(overlay).toHaveText("Wren");
    const read = page.waitForResponse("**/api/voice/mute", { timeout: 2500 });
    await page.clock.runFor(200);
    const { state } = await (await read).json() as { state: VoiceState };
    expect(state.speech.overlay?.current?.name).toBe("Wren");
    expect(JSON.stringify(state.speech)).not.toContain("Original report");
    await speaker.end();
    await postReport(daemon, finch, "Fresh report");
    await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseStart)).toBe(true);
    const handoff = page.waitForResponse(playbackWait, { timeout: 2500 });
    release();
    const next = (await (await handoff).json() as { state: VoiceState }).state.speech;
    expect(next.overlay?.current?.name).toBe("Finch");
    expect(next.overlay?.current?.caption).toBeUndefined();
    expect(JSON.stringify(next)).not.toContain("Fresh report");
    await expect(overlay).toHaveText("Finch");
    await capture(overlay, "call-sign-only-finch");
    const progress = page.waitForResponse("**/api/voice/mute");
    await page.clock.runFor(200);
    await progress;
    const stop = page.waitForResponse(playbackWait, { timeout: 2500 });
    await speaker.end("stopped");
    const ended = (await (await stop).json() as { state: VoiceState }).state.speech.overlay!;
    expect(ended.stoppedPart?.jobId).toBe(next.overlay!.current!.jobId);
    expect(ended.current).toBeNull();
    await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
    await page.clock.runFor(1000);
    await expect(overlay).toHaveCount(0);
    await page.clock.runFor(100);
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseNextStop!());
    await expect(overlay).toHaveCount(0);
  }, false);
});

test("speaker overlay restores captions from a newer opt-in before the handoff stream arrives", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const { overlay, line, progress } = await heldHandoff(page, daemon, wren, speaker, "restore", "wait");
    expect(progress.current?.caption).toBeUndefined();
    await expect(overlay).toHaveText("Finch");
    // Let Finch's ordinary progress check finish with captions still off.
    const first = page.waitForResponse("**/api/voice/mute", { timeout: 2500 });
    await page.clock.runFor(250);
    const before = (await (await first).json() as { state: VoiceState }).state.speech.overlay!;
    expect(before.current?.name).toBe("Finch");
    expect(before.current?.caption).toBeUndefined();
    await expect(line).toHaveCount(0);
    await capture(overlay, "before-caption-opt-in");
    await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: true } }, "PUT");
    await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releasePreference)).toBe(true);
    await waitForCaptionTimings(daemon);
    const read = page.waitForResponse("**/api/voice/mute", { timeout: 2500 });
    await page.evaluate(() => (window as HeldPlaybackEvents).releasePreference!());
    await page.clock.runFor(250);
    const fresh = (await (await read).json() as { state: VoiceState }).state.speech.overlay!;
    expect(fresh.playbackRevision).toBe(progress.playbackRevision);
    expect(fresh.current?.caption?.jobId).toBe(progress.current!.jobId);
    expect(fresh.current?.caption?.text).toContain("“Fresh");
    expect(fresh.current?.caption?.wordStartsMs?.length).toBeGreaterThan(1);
    await page.clock.runFor(200);
    await expect(overlay.locator("strong")).toHaveText("Finch");
    await expect(line).toHaveText(/^I\b/);
    await expect(line).not.toContainText("Original");
    await capture(overlay, "restored-finch-caption");
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseStart!());
    await expect(line).toHaveText(/^I\b/);
    await speaker.end("finished");
    await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseNextStop)).toBe(true);
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseNextStop!());
    await expect(line).toHaveText(fresh.current!.caption!.text, { timeout: 2000 });
  });
});

for (const setting of ["held", "delivered"] as const) {
  test(`speaker overlay retires Wren after Finch finishes with the captions-off event ${setting}`, async ({ dashboard: page, daemon }) => {
    await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
      const { overlay, progress, finchJob } = await heldHandoff(page, daemon, wren, speaker, `captions-off-${setting}`, "wait");
      expect(progress.captions).toBe(false);
      expect(progress.stoppedPart).toEqual({ jobId: finchJob, part: 1, completed: true });
      await expect(overlay).toHaveCount(0, { timeout: 1500 });
      if (process.env.MC_E2E_EVIDENCE && setting === "delivered") {
        const dir = artifactsDir("voice-spoken-announcements");
        mkdirSync(dir, { recursive: true });
        await page.screenshot({ path: dir + "wait-hidden-retired.png",
          clip: { x: page.viewportSize()!.width - 640, y: 0, width: 640, height: 300 } });
      }
      if (setting === "held") await page.evaluate(() => (window as HeldPlaybackEvents).releaseDisabled!());
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseOptOut!());
      await page.clock.runFor(450);
      await expect(overlay).toHaveCount(0);
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseStart!());
      await page.clock.runFor(450);
      await expect(overlay).toHaveCount(0);
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseNextStop!());
      await expect(overlay).toHaveCount(0);
    });
  });
}

for (const scenario of ["playing", "finished"] as const) {
  test(`speaker overlay reconciles a delayed playback wait when Finch is ${scenario}`, async ({ dashboard: page, daemon }) => {
    await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
      const { overlay, line, progress, finchJob } = await heldHandoff(page, daemon, wren, speaker, scenario, "wait");
      if (scenario === "playing") {
        expect(progress.current?.name).toBe("Finch");
        await expect(overlay.locator("strong")).toHaveText("Finch", { timeout: 1500 });
        await expect(line).toHaveText("I");
        await page.clock.runFor(850);
        await expect(line).toHaveText("I published “Fresh");
        await capture(overlay, "wait-handoff-playing");
      } else {
        expect(progress.current).toBeNull();
        expect(progress.stoppedPart).toEqual({ jobId: finchJob, part: 1, completed: true });
        await expect(overlay).toHaveCount(0, { timeout: 1500 });
        await page.clock.runFor(850);
        await expect(overlay).toHaveCount(0);
        if (process.env.MC_E2E_EVIDENCE) {
          const dir = artifactsDir("voice-spoken-announcements");
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: dir + "wait-handoff-finished.png",
            clip: { x: page.viewportSize()!.width - 640, y: 0, width: 640, height: 300 } });
        }
      }
      if (process.env.MC_E2E_EVIDENCE) {
        console.log("Wait returned after Wren's progress read, with handoff events held", {
          scenario, playbackRevision: progress.playbackRevision, displayed: await overlay.allTextContents(),
        });
      }
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
      await page.clock.runFor(1001);
      if (scenario === "playing") await expect(overlay.locator("strong")).toHaveText("Finch");
      else await expect(overlay).toHaveCount(0);
    });
  });
}

test("speaker overlay retires Wren when HTTP already reports Finch finished", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const { overlay, progress, finchJob } = await heldHandoff(page, daemon, wren, speaker, "finished");
    expect(progress.current).toBeNull();
    expect(progress.stoppedPart).toEqual({ jobId: finchJob, part: 1, completed: true });
    await expect(overlay).toHaveCount(0, { timeout: 1500 });
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
    await page.clock.runFor(450);
    await expect(overlay).toHaveCount(0);
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseStart!());
    await page.clock.runFor(450);
    await expect(overlay).toHaveCount(0);
    if (process.env.MC_E2E_EVIDENCE) {
      const dir = artifactsDir("voice-spoken-announcements");
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: dir + "progress-finished.png",
        clip: { x: page.viewportSize()!.width - 640, y: 0, width: 640, height: 300 } });
    }
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseNextStop!());
    await expect(overlay).toHaveCount(0);
  });
});

test("speaker overlay orders stream caption opt-outs by settings revision while HTTP playback is ahead", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const { overlay, line, progress } = await heldHandoff(page, daemon, wren, speaker, "opt-out");
    expect(progress.captions).toBe(true);
    await expect(overlay.locator("strong")).toHaveText("Finch");
    await expect(line).toHaveText("I");
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
    const revision = await page.evaluate(() => (window as HeldPlaybackEvents).releaseOptOut!());
    expect(revision).toBeLessThan(progress.playbackRevision);
    // The first opt-out preceded the opt-in already confirmed by HTTP.
    await page.clock.runFor(450);
    await expect(line).toHaveText("I published");
    // A genuinely newer opt-out must hide Finch's words even if delivered
    // with Wren's old playback revision before the handoff event.
    await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: false } }, "PUT");
    await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releasePreference)).toBe(true);
    await page.evaluate(() => (window as HeldPlaybackEvents).releasePreference!());
    await expect(line).toHaveCount(0, { timeout: 1500 });
    await page.clock.runFor(850);
    await expect(overlay).toHaveText("Finch");
    await expect(line).toHaveCount(0);
    await expect(overlay).toHaveCSS("animation-name", "none");
    expect(speaker.playing).toBe(true);
    await capture(overlay, "progress-opt-out");
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseStart!());
    await expect(overlay).toHaveText("Finch");
    await expect(line).toHaveCount(0);
  });
});

test("speaker overlay hands off to the newer HTTP playback while both stream events are held", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async (wren, speaker) => {
    const { overlay, line, progress } = await heldHandoff(page, daemon, wren, speaker, "playing");
    expect(progress.current?.name).toBe("Finch");
    expect(progress.stoppedPart).toBeUndefined();
    await expect(overlay.locator("strong")).toHaveText("Finch", { timeout: 1500 });
    await expect(line).toHaveText("I");
    await page.clock.runFor(850);
    await expect(line).toHaveText("I published “Fresh");
    await capture(overlay, "progress-handoff-before-stream");

    // Deliver Wren's old stop on its own. Finch keeps speaking even after
    // Wren's entire removal deadline, then rejoins the stream without rewinding.
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
    await page.clock.runFor(1001);
    await expect(overlay.locator("strong")).toHaveText("Finch");
    await expect(overlay).toHaveCSS("animation-name", "none");
    await expect(line).toContainText("Fresh report” in");
    const visible = await line.innerText();
    await page.evaluate(() => (window as HeldPlaybackEvents).releaseStart!());
    await expect(line).toHaveText(visible);
    await capture(overlay, "progress-handoff-rejoined");
  });
});

test("speaker overlay stops at the HTTP progress snapshot before a delayed barge-in event", async ({ dashboard: page, daemon }) => {
  await withHeldPlaybackEvents(page, daemon, async wren => {
    // Exercise the scheduled progress read as a fallback if the independent wait fails.
    let waits = 0;
    await page.route(playbackWait, route => {
      waits++;
      return route.abort();
    });
    const state = async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state;
    const shortcut = await beVoiceShortcut(daemon, await state());
    try {
      await pausePlaybackClock(page);
      await postReport(daemon, wren, "Preview status");
      const overlay = page.getByRole("complementary", { name: "Current speaker" });
      const line = overlay.locator("p");
      await expect(line).toHaveText("I");
      const part = (await state()).speech.overlay!.current!.caption!;
      const boundary = part.durationMs / part.text.split(" ").length;
      await expect.poll(() => waits).toBe(2);
      await shortcut.set(true);
      await expect.poll(() => page.evaluate(() => !!(window as HeldPlaybackEvents).releaseStop)).toBe(true);
      // The browser's scheduled read now reaches the real daemon after barge-in.
      const response = page.waitForResponse("**/api/voice/mute");
      await page.clock.runFor(200);
      const { state: snapshot } = await (await response).json() as { state: VoiceState };
      const stop = snapshot.speech.overlay!;
      expect(stop.current).toBeNull();
      expect(stop.stoppedPart).toEqual({ jobId: part.jobId, part: part.part, completed: false,
        spokenWords: 1, matchedWords: part.wordStartsMs!.length });
      expect(stop.stoppedAt! - part.startedAt).toBeLessThan(boundary);
      await expect(overlay).toHaveCSS("animation-name", "speaker-fade", { timeout: 1500 });
      const delay = await overlay.evaluate(el => parseFloat(getComputedStyle(el).animationDelay) * 1000);
      const pastBoundary = Math.ceil(boundary) + 50 - 200;
      await page.clock.runFor(pastBoundary);
      await expect(line).toHaveText("I");
      expect(waits).toBe(2);
      await capture(overlay, "progress-stop-before-stream");
      if (process.env.MC_E2E_EVIDENCE) {
        console.log("HTTP stop before stream delivery", { stoppedMs: stop.stoppedAt! - part.startedAt,
          nextWordMs: boundary, checkedAtMs: 200 + pastBoundary, caption: await line.innerText(), fadeDelayMs: delay });
      }
      // The duplicate stream event must not restart the hold or fade.
      await page.evaluate(() => (window as HeldPlaybackEvents).releaseStop!());
      await page.clock.runFor(Math.ceil(delay + 200) - pastBoundary - 1);
      await expect(line).toHaveText("I");
      await page.clock.runFor(1);
      await expect(overlay).toHaveCount(0);
      await shortcut.set(false);
    } finally { shortcut.stop(); }
  });
});

test("speaker overlay shortens or skips a delayed fade and caps late barge-in captions at the stop", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  for (const id of ["voice-spoken-replies", "voice-speaker-overlay"]) {
    await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled: true }, "PUT");
  }
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    await downloadSpeakerVoices(page);
    const wren = await runningAgent(page, daemon, "Wren");
    type DelayedStop = Window & { delayMs: number; stopped?: Promise<{ delay: number | null; removed: number }> };
    await page.addInitScript(() => {
      const win = window as DelayedStop;
      window.EventSource = class extends EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          if (String(url) !== "/events") return;
          let playing = false;
          this.addEventListener("message", event => {
            const frame = JSON.parse(event.data);
            if (frame.type !== "voice_state") return;
            if (frame.state.speech.overlay?.current) {
              playing = true;
              return;
            }
            if (!playing) return;
            event.stopImmediatePropagation();
            if (win.stopped) return;
            const start = performance.now();
            const pill = document.querySelector('[aria-label="Current speaker"]')!;
            win.stopped = new Promise(resolve => {
              let delay: number | null = null;
              let removed: number | undefined;
              let delivered = false;
              const observe = () => {
                if (!pill.isConnected) {
                  removed ??= performance.now() - start;
                  if (delivered) return resolve({ delay, removed });
                }
                const animation = pill.getAnimations().find(a => a instanceof CSSAnimation && a.animationName === "speaker-fade");
                if (animation) delay = animation.effect!.getTiming().delay!;
                requestAnimationFrame(observe);
              };
              requestAnimationFrame(observe);
              window.setTimeout(() => {
                playing = false;
                delivered = true;
                this.onmessage?.(event);
              }, win.delayMs);
            });
          });
        }
      };
    });
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.reload();
    await expect(page.getByRole("navigation", { name: "The Line" })).toBeVisible();
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const delayStop = (ms: number) => page.evaluate(delay => {
      const win = window as DelayedStop;
      delete win.stopped;
      win.delayMs = delay;
    }, ms);
    // Keep the stream-only fallback cases and then exercise a real wait in
    // always-on mode with the default call-sign-only display.
    await page.route("**/api/voice/mute*", route => route.abort());
    for (const [ms, outcome] of [[700, "finished"], [900, "stopped"], [1100, "stopped"]] as const) {
      if (ms === 1100) await page.unroute("**/api/voice/mute*");
      await delayStop(ms);
      await postReport(daemon, wren, "Playback " + ms);
      await expect(overlay).toHaveText("Wren");
      if (ms === 1100) await page.waitForResponse("**/api/voice/mute", { timeout: 2500 });
      await speaker.end(outcome);
      await expect.poll(() => page.evaluate(() => !!(window as DelayedStop).stopped)).toBe(true);
      const { delay, removed } = await page.evaluate(() => (window as DelayedStop).stopped!);
      if (process.env.MC_E2E_EVIDENCE) {
        console.log("Speaker fade", { outcome, heldMs: ms, cssDelayMs: delay, removedAfterStopMs: Math.round(removed) });
      }
      // The pill is anchored to the stop the frame reports, so the CSS delay is the hold left after
      // `ms`, moved by the frame's lag and by the page's estimate of the daemon clock, either way;
      // LAG_MS bounds both on a loaded host. The removal follows from the delay the pill was given:
      // it leaves no sooner than that fade ends, held plus the CSS delay plus the fade, because the
      // frame lands `ms` after `start` at the earliest and the removal timer rounds up.
      const LAG_MS = 150;
      const SHOWN_MS = SPEAKER_HOLD_MS + SPEAKER_FADE_MS;
      if (ms < SHOWN_MS) {
        expect(delay).not.toBeNull();
        expect(Math.abs(delay! - (SPEAKER_HOLD_MS - ms))).toBeLessThan(LAG_MS);
        expect(removed).toBeGreaterThanOrEqual(ms + delay! + SPEAKER_FADE_MS);
      } else {
        expect(delay).not.toBeNull();
        expect(removed).toBeGreaterThanOrEqual(SHOWN_MS - LAG_MS);
        expect(removed).toBeLessThan(ms);
      }
      expect(removed).toBeLessThan(Math.max(SHOWN_MS, ms) + LAG_MS);
      await expect(overlay).toHaveCount(0);
    }

    // The progress read already finished. Stop during word three and hold the
    // stream past word four. Even a temporary fourth word would be unspoken.
    await api(daemon, "/api/voice/config", { listeningMode: "push-to-talk", spokenReplies: { liveCaptions: true } }, "PUT");
    const state = async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state;
    const shortcut = await beVoiceShortcut(daemon, await state());
    try {
      await pausePlaybackClock(page);
      await delayStop(500);
      await postReport(daemon, wren, "Preview status");
      const line = overlay.locator("p");
      await expect(line).toHaveText("I");
      const part = (await state()).speech.overlay!.current!.caption!;
      const step = part.durationMs / part.text.split(" ").length;
      const interruptAt = Math.floor(2.5 * step);
      const progress = page.waitForResponse("**/api/voice/mute");
      await page.clock.runFor(200);
      const { state: sample } = await (await progress).json() as { state: VoiceState };
      expect(sample.speech.overlay?.current?.caption?.jobId).toBe(part.jobId);
      await page.clock.runFor(interruptAt - 200);
      await expect(line).toHaveText("I published “Preview");
      const visible = await line.innerText();
      const changes = await line.evaluateHandle(element => {
        const seen = new Set([element.textContent]);
        const observer = new MutationObserver(records => {
          for (const record of records) {
            if (record.oldValue !== null) seen.add(record.oldValue);
          }
          seen.add(element.textContent);
        });
        observer.observe(element, { childList: true, characterData: true, characterDataOldValue: true, subtree: true });
        return () => { observer.disconnect(); return [...seen]; };
      });
      await expect.poll(async () => (await state()).speech.overlay?.current?.caption?.elapsedMs,
        { intervals: [20] }).toBeGreaterThanOrEqual(interruptAt);
      const confirmation = page.waitForResponse(playbackWait);
      await shortcut.set(true);
      const { state: confirmed } = await (await confirmation).json() as { state: VoiceState };
      expect(confirmed.mode).toBe("push-to-talk");
      expect(confirmed.speech.overlay?.stoppedPart).toEqual({ jobId: part.jobId, part: part.part, completed: false,
        spokenWords: 3, matchedWords: part.wordStartsMs!.length });
      await expect.poll(() => speaker.playing).toBe(false);
      await expect.poll(() => page.evaluate(() => !!(window as DelayedStop).stopped)).toBe(true);
      const stopped = (await state()).speech.overlay!.stoppedAt! - part.startedAt;
      expect(confirmed.speech.overlay!.stoppedAt! - part.startedAt).toBe(stopped);
      expect(stopped).toBeGreaterThanOrEqual(2 * step);
      expect(stopped).toBeLessThan(3 * step);
      await page.clock.runFor(350);
      expect(interruptAt + 350).toBeGreaterThan(3 * step);
      await expect(line).toHaveText(visible, { timeout: 1000 });
      await capture(overlay, "frozen-before-stop-stream");
      await page.clock.runFor(150);
      await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
      await expect(line).toHaveText(visible);
      await capture(overlay, "frozen-after-stop-stream");
      await page.clock.runFor(250);
      await expect(line).toHaveText(visible);
      const seen = await changes.evaluate(finish => finish());
      expect(seen).toEqual([visible]);
      if (process.env.MC_E2E_EVIDENCE) {
        console.log("Talk key confirmed before delayed stop delivery", { stoppedMs: stopped, nextWordMs: 3 * step,
          streamHeldMs: 500, observedCaptions: seen });
      }
      await changes.dispose();
      await shortcut.set(false);
    } finally { shortcut.stop(); }
  } finally { await speaker.exit(); }
});

test("speaker overlay shows the current call sign, captions only spoken words and fades on end or barge-in", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await enableVoice(daemon);
  const flag = (id: string, enabled: boolean) => api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");
  await flag("voice-spoken-replies", true);
  // The overlay is on by default. This test starts from an operator who switched it off.
  await flag("voice-speaker-overlay", false);
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  const state = async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state;
  const overlay = page.getByRole("complementary", { name: "Current speaker" });
  const settings = page.getByRole("group", { name: "Speaker display" });
  const toggle = settings.getByRole("checkbox", { name: "Speaker overlay" });
  const captions = settings.getByRole("checkbox", { name: "Live captions" });
  const snapshot = async (name: string) => {
    if (!process.env.MC_E2E_EVIDENCE) return;
    const dir = artifactsDir("speaker-overlay");
    mkdirSync(dir, { recursive: true });
    const width = page.viewportSize()!.width;
    await page.screenshot({ path: dir + name + ".png", clip: { x: width - 640, y: 0, width: 640, height: 300 } });
  };
  try {
    await openSpokenRepliesSection(page, "Answers", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    await expect(replies.getByRole("checkbox", { name: "Direct answers" })).toBeVisible();
    await openSpokenRepliesSection(page, "Names & captions");
    await expect(toggle).toHaveCount(0);
    const disabled = await page.request.put(daemon.baseURL + "/api/voice/config", { data: { spokenReplies: { liveCaptions: true } } });
    expect(disabled.status()).toBe(404);
    await flag("voice-speaker-overlay", true);
    await expect(toggle).toBeChecked();
    await expect(captions).not.toBeChecked();
    await flag("voice-spoken-replies", false);
    await expect(settings).toHaveCount(0);
    await flag("voice-spoken-replies", true);
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect(captions).toBeDisabled();
    await toggle.check();
    await expect(captions).toBeEnabled();
    await downloadSpeakerVoices(page);
    const wren = await runningAgent(page, daemon, "Wren");
    const finch = await runningAgent(page, daemon, "Finch");
    await page.goto(daemon.baseURL + "/#/fleet");
    await expect(overlay).toHaveCount(0);
    await postReport(daemon, wren, "Build status");
    await expect(overlay).toHaveText("Wren");
    await expect(overlay).toHaveCSS("pointer-events", "none");
    const expectClearOfShipped = async () => {
      const strip = page.getByRole("navigation", { name: "The Line" });
      const shipped = strip.getByRole("button", { name: /^Shipped,/ });
      await expect(shipped).toBeVisible();
      const box = (await overlay.boundingBox())!;
      const status = (await shipped.boundingBox())!;
      const band = (await strip.boundingBox())!;
      expect(box.x + box.width).toBeCloseTo(page.viewportSize()!.width - 20, 0);
      expect(box.y).toBeGreaterThanOrEqual(status.y + status.height);
      expect(box.y).toBeLessThanOrEqual(band.y + band.height + 12);
    };
    await expectClearOfShipped();
    expect((await overlay.boundingBox())!.height).toBeLessThanOrEqual(36);
    await snapshot("call-sign");
    // Playwright controls the unmount timer. Chromium runs CSS animations on a
    // separate timeline, so seek the actual fade to the same elapsed times.
    await pausePlaybackClock(page);
    await speaker.end();
    await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
    await expect(overlay).toHaveCSS("animation-delay", "0.8s");
    await expect(overlay).toHaveCSS("animation-duration", "0.2s");
    let elapsed = 0;
    const opacityAt = async (ms: number) => {
      await page.clock.runFor(ms - elapsed);
      elapsed = ms;
      return overlay.evaluate((node, time) => {
        const fade = node.getAnimations().find(animation => animation instanceof CSSAnimation && animation.animationName === "speaker-fade")!;
        fade.pause();
        fade.currentTime = time;
        return Number(getComputedStyle(node).opacity);
      }, ms);
    };
    expect(await opacityAt(799)).toBe(1);
    const halfway = await opacityAt(900);
    expect(halfway).toBeGreaterThan(0);
    expect(halfway).toBeLessThan(1);
    await snapshot("fade-900ms");
    expect(await opacityAt(999)).toBeLessThan(halfway);
    await page.clock.runFor(1);
    await expect(overlay).toHaveCount(0);
    await page.clock.setSystemTime(new Date());
    await page.clock.resume();

    await openSpokenRepliesSection(page, "Names & captions", daemon.baseURL);
    await captions.check();
    await expect.poll(async () => (await state()).speech.overlay?.captions).toBe(true);
    await page.reload();
    await openSpokenRepliesSection(page, "Names & captions");
    await expect(captions).toBeChecked();
    await capture(settings, "speaker-settings");
    await api(daemon, "/api/voice/config", { listeningMode: "push-to-talk" }, "PUT");
    const shortcut = await beVoiceShortcut(daemon, await state());
    try {
      await page.goto(daemon.baseURL + "/#/fleet");
      await postReport(daemon, wren, "Build status");
      await expect(overlay).toContainText("I published");
      await expect(overlay).not.toContainText("your inbox.");
      await expect(overlay).toContainText("I published “Build status” in your inbox.");
      await expect(overlay).not.toContainText("Every check passed");
      await expectClearOfShipped();
      await snapshot("live-captions");
      const starts = speaker.acceptedStarts;
      await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: false } }, "PUT");
      await expect(overlay).toHaveText("Wren");
      await expect(overlay.locator("strong")).toBeVisible();
      expect(speaker.playing).toBe(true);
      expect(speaker.acceptedStarts).toBe(starts);
      await snapshot("captions-off-mid-playback");
      await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: true } }, "PUT");
      await expect(overlay).toContainText("I published “Build status” in your inbox.");

      // Let Wren's removal timer arm before Finch starts, then cross its deadline
      // while the listener is still holding Finch's audio.
      await page.clock.pauseAt(await page.evaluate(() => new Date(Date.now() + 500).toISOString()));
      await speaker.end();
      await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
      // A dashboard an hour ahead must not reveal the whole part on arrival.
      await page.clock.setSystemTime(new Date(Date.now() + 3_600_000));
      await postReport(daemon, finch, "Preview status");
      await expect(overlay.locator("strong")).toHaveText("Finch");
      await expect(overlay).not.toContainText("Build status");
      const line = overlay.locator("p");
      await expect(line).toHaveText("I");
      await snapshot("clock-ahead-start");
      const finchCaption = (await state()).speech.overlay!.current!.caption!;
      const interruptAt = 1001;
      await page.clock.runFor(500);
      await expect(line).toHaveText("I published");
      await page.clock.runFor(interruptAt - 500);
      await expect(overlay.locator("strong")).toHaveText("Finch");
      await expect(overlay).toBeVisible();
      await expect(overlay).toHaveCSS("opacity", "1");
      await expect(line).toBeVisible();
      expect(speaker.playing).toBe(true);
      await snapshot("finch-after-handoff");
      const interrupted = await line.innerText();
      expect(interrupted).toBe("I published “Preview");
      // The pause jumped 500 ms ahead before Finch began. Let the listener
      // reach the virtual clock before stamping the interruption.
      await expect.poll(async () => (await state()).speech.overlay?.current?.caption?.elapsedMs,
        { intervals: [100] }).toBeGreaterThanOrEqual(interruptAt + 500);
      await shortcut.set(true);
      await expect.poll(() => speaker.playing).toBe(false);
      await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
      await expect(line).toHaveText(interrupted);

      // Cross the next word's deadline, then check the same words mid-fade.
      const step = finchCaption.durationMs / finchCaption.text.split(" ").length;
      // If playback got ahead of the dashboard, interruption must not add words.
      expect((await state()).speech.overlay!.stoppedAt! - finchCaption.startedAt).toBeGreaterThanOrEqual(3 * step);
      const nextWord = Math.ceil(step * interrupted.split(" ").length) - interruptAt;
      expect(nextWord).toBeGreaterThan(0);
      elapsed = 0;
      expect(await opacityAt(nextWord + 1)).toBe(1);
      await expect(line).toHaveText(interrupted);
      expect(await opacityAt(900)).toBeCloseTo(halfway);
      await expect(line).toBeVisible();
      await expect(line).toHaveText(interrupted);
      await snapshot("barge-in-900ms");
      // A caption opt-out during the fade discards the words for good, without
      // restarting the call sign's original removal timer.
      await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: false } }, "PUT");
      await expect(line).toHaveCount(0);
      await expect(overlay).toHaveText("Finch");
      await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: true } }, "PUT");
      await expect.poll(async () => (await state()).speech.overlay?.captions).toBe(true);
      await expect(overlay).toHaveText("Finch");
      await snapshot("barge-in-captions-restored");
      expect(await opacityAt(999)).toBeGreaterThan(0);
      await expect(line).toHaveCount(0);
      await page.clock.runFor(1);
      await expect(overlay).toHaveCount(0);
      await shortcut.set(false);

      // An hour behind, the same monotonic clock still advances the 13-word WAV.
      await page.clock.setSystemTime(new Date(Date.now() - 3_600_000));
      await postReport(daemon, wren, "All tests pass after recent web app fixes");
      await expect(overlay).toContainText("Wren");
      await expect(line).toHaveText("I");
      const { durationMs } = (await state()).speech.overlay!.current!.caption!;
      const lastTwelve = "published “All tests pass after recent web app fixes” in your inbox.";
      expect(heard(speaker.lastAudio)?.text).toBe("I " + lastTwelve);
      let played = 0;
      for (const [count, expected] of [
        [11, "I published “All tests pass after recent web app fixes” in"],
        [12, "I published “All tests pass after recent web app fixes” in your"],
        [13, lastTwelve],
      ] as const) {
        // The first word appears at playback start.
        const reveal = Math.ceil((count - 1) * durationMs / 13);
        await page.clock.runFor(reveal - played);
        played = reveal;
        await expect(line).toHaveText(expected);
        await snapshot(`rolling-${count}`);
      }
      await api(daemon, "/api/voice/config", { spokenReplies: { speakerOverlay: false } }, "PUT");
      await expect(overlay).toHaveCount(0);
      await api(daemon, "/api/voice/config", { spokenReplies: { speakerOverlay: true } }, "PUT");
      await expect(line).toHaveText(lastTwelve);
      await page.clock.setSystemTime(new Date());
      await page.clock.resume();
      await flag("voice-speaker-overlay", false);
      await expect(overlay).toHaveCount(0);
      expect(speaker.playing).toBe(true);
      await speaker.end();
    } finally { shortcut.stop(); }
  } finally { await speaker.exit(); }
});
