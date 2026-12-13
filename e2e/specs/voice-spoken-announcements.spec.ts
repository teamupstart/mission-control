import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { Locator, Page } from "@playwright/test";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import type { ResidentLaunchResult, ResidentProfile } from "../../src/shared/residents.ts";
import type { Session } from "../../src/shared/types.ts";
import { parseWrittenReply, requestLine } from "../../src/shared/voice-direct-answers.ts";
import { announcementKey, type SpeakerSummary } from "../../src/shared/voice-announcements.ts";
import type { VoiceState } from "../../src/shared/voice.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { startDevDashboard } from "../fixtures/dev-dashboard.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test as base } from "../fixtures/test.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { beSpeaker, beVoiceShortcut, enableVoice, startModelServer, voiceToken, type ModelServer } from "../fixtures/voice.ts";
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
    await expect.poll(saved).toEqual({ workStarted: false, completionAcknowledgment: false, directAnswers: true, scope: "addressed", intent: "questions", inboxQuestions: true, reports: false, privateAnnouncements: false, sayCallSign: false, holdDuringCalls: true, replyFiling: "unspoken", replyScope: "voice-and-cued", replyRetentionDays: 7, answerLength: "brief" });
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
    await expect.poll(saved).toEqual({ workStarted: false, completionAcknowledgment: false, directAnswers: true, scope: "addressed", intent: "questions", inboxQuestions: true, reports: true, privateAnnouncements: true, sayCallSign: false, holdDuringCalls: true, replyFiling: "unspoken", replyScope: "voice-and-cued", replyRetentionDays: 7, answerLength: "brief" });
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
    const replies = page.getByRole("region", { name: "Spoken replies" });
    await replies.getByRole("button", { name: /^Download/ }).click();
    await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.");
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

test("the transcript retries a typed request marker with Voice addressing off and preserves its literal copy", async ({ dashboard: page, daemon }) => {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice", enabled: false }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const agent = await runningAgent(page, daemon, "Finch");
  await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat" }, "PUT");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
  const box = page.getByPlaceholder(/^Reply to this session/);
  const words = "Show the fixture receipt example";
  try {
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
    const delivered = page.getByRole("article").filter({ hasText: words });
    const copied = page.getByRole("article").filter({ hasText: "I copied this request line from the terminal." });
    await expect(delivered).toContainText(marker);
    await expect(copied).toContainText(marker);
    await expect(page.getByText("An exported receipt looks like this.", { exact: true })).toBeVisible();
    await before;
    withDaemonDb(daemon, db => db.exec("DROP TRIGGER hold_request_scan"));
    const readBinding = () => withDaemonDb(daemon, db => db.prepare("SELECT request_record_id FROM operator_request_deliveries WHERE request_id = ?").get(id))?.request_record_id;
    await expect.poll(readBinding).toEqual(expect.any(String));
    await expect(delivered).toContainText(words);
    await expect(delivered).not.toContainText(marker);
    await expect(copied).toContainText(marker);
    await capture(delivered, "voice-off-verified-request");
    await capture(copied, "voice-off-literal-request");
  } finally {
    withDaemonDb(daemon, db => db.exec("DROP TRIGGER IF EXISTS hold_request_scan"));
  }
});

test("conversation names reach spoken replies at the listener and change on reactivation", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    await replies.getByRole("button", { name: /^Download/ }).click();
    await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.", { timeout: 30_000 });
    const agent = await runningAgent(page, daemon, "Finch");
    const identity = await api<SpeakerSummary>(daemon, "/api/voice/speakers?session=" + encodeURIComponent(agent.id));
    const save = async (name: string) => {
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
  await page.goto(daemon.baseURL + "/#/settings/feature-flags");
  await expect(page.getByText(/Hear direct answers and inbox announcements/)).toBeVisible();
  await page.getByRole("button", { name: "Spoken inbox announcements: off", exact: true }).click();
  await expect(page.getByRole("button", { name: "Spoken inbox announcements: on", exact: true })).toBeVisible();
  const speaker = await beSpeaker(daemon);
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    const scope = replies.getByLabel("When to answer aloud");
    const intent = replies.getByLabel("Addressed messages");
    await expect(scope).toHaveValue("addressed");
    await expect(intent).toHaveValue("questions");
    const other = await page.context().newPage();
    await openVoiceTab(other, "Spoken replies", daemon.baseURL);
    await other.getByRole("checkbox", { name: "Direct answers" }).uncheck();
    await expect(scope).toBeDisabled();
    await replies.getByRole("checkbox", { name: "Direct answers" }).check();
    await expect(other.getByRole("checkbox", { name: "Direct answers" })).toBeChecked();
    await replies.getByRole("button", { name: /^Download/ }).click();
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
    await box.press("Enter");
    const writtenAnswer = page.getByRole("article").filter({ has: page.getByText("The build passed.", { exact: true }) });
    await expect(writtenAnswer).toBeVisible();
    await expect(writtenAnswer).not.toContainText("[mission-control:final receipt=");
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
    const replies = page.getByRole("region", { name: "Spoken replies" });
    await replies.getByRole("button", { name: /^Download/ }).click();
    await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.");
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
      const replies = page.getByRole("region", { name: "Spoken replies" });
      await replies.getByRole("button", { name: /^Download/ }).click();
      await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.");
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
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    const peer = await page.context().newPage();
    await openVoiceTab(peer, "Spoken replies", daemon.baseURL);
    await replies.getByLabel("Direct answers", { exact: true }).uncheck();
    for (const name of ["Work started", "Completion acknowledgment"]) {
      const control = replies.getByRole("checkbox", { name, exact: true });
      await expect(control).not.toBeChecked();
      await control.check();
      await expect(peer.getByRole("checkbox", { name, exact: true })).toBeChecked();
    }
    await replies.getByRole("button", { name: /^Download/ }).click();
    await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.");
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
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    const completion = replies.getByRole("checkbox", { name: "Completion acknowledgment", exact: true });
    await completion.check();
    await expect(completion).toBeChecked();
    await replies.getByRole("button", { name: /^Download/ }).click();
    await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.");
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
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    await replies.getByRole("checkbox", { name: "Direct answers", exact: true }).uncheck();
    await replies.getByRole("checkbox", { name: "Work started", exact: true }).check();
    await replies.getByRole("checkbox", { name: "Completion acknowledgment", exact: true }).check();
    await replies.getByRole("button", { name: /^Download/ }).click();
    await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.");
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
