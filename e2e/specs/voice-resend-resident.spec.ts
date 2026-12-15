import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { ResidentLaunchResult, ResidentProfile } from "../../src/shared/residents.ts";
import type { Session } from "../../src/shared/types.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";
import { beSpeaker, sayAccepted, startModelServer, type ModelServer } from "../fixtures/voice.ts";
import { setupCards } from "../fixtures/voice-cards.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";
import { startDevDashboard } from "../fixtures/dev-dashboard.ts";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";

// Synthesis through the fixture listener: each WAV is tagged with the voice and line it was asked for.
const speaking = test.extend<{ models: ModelServer }>({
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

/** The line the fixture listener last played. */
function heardLine(audio: Uint8Array | null): string | null {
  if (!audio) return null;
  const at = Buffer.from(audio).toString("latin1").lastIndexOf(SYNTH_TAG);
  return at < 0 ? null : (JSON.parse(Buffer.from(audio.subarray(at + SYNTH_TAG.length)).toString("utf8")) as { text: string }).text;
}

// A resend to a resident ("send that to Bugfix", docs/voice.md#resending-a-lost-message) reaches it
// as a voice request with the voice answer policy, so `spoken_reply` finds a delivered voice
// request and the answer plays: when the resident is idle, just relaunched from the card, or busy
// so the resend waits in its queue and the operator pulls it back into the composer to send it.

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(daemon.baseURL + path, {
    method: method ?? (body === undefined ? "GET" : "POST"), headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

interface Delivery { request_id: string; channel: string; answer_policy: string | null; resident_run_id: string | null }

/** Voice cards with a short cancel window, spoken replies on, and a resident that answers to Bugfix. */
async function setupBugfix(page: Page, daemon: DaemonHandle): Promise<ResidentProfile> {
  await setupCards(page, daemon, 3);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  // Replies in the inbox is on by default and would add "More is in your inbox." to the spoken answer.
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-inbox-replies", enabled: false }, "PUT");
  return await api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
    identity: { name: "Bug Fixer", referenceName: "Bugfix", description: "Inspects bug fixes" },
    persona: { personaId: "builtin:code-risk-reviewer" }, workspace: { defaultRepoRoot: daemon.repo },
  } });
}

async function launch(daemon: DaemonHandle, profile: ResidentProfile, requestId: string) {
  return (await api<ResidentLaunchResult>(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId })).run;
}

/** The resident's bound session, and what the operator's requests to it were recorded as. */
async function residentSession(daemon: DaemonHandle) {
  let sessionId: string | undefined;
  await expect.poll(async () => {
    const sessions = await api<Session[]>(daemon, "/api/sessions");
    sessionId = sessions.find(session => session.task?.kind === "resident" && session.agentSessionId)?.id;
    return sessionId;
  }, { timeout: 60_000 }).toBeTruthy();
  const deliveries = () => withDaemonDb(daemon, db => db.prepare(
    `SELECT request_id, channel, answer_policy, resident_run_id FROM operator_request_deliveries
      WHERE session_id = ? ORDER BY delivered_at`).all(sessionId!) as unknown as Delivery[]);
  return { sessionId: sessionId!, deliveries };
}

async function evidence(target: Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-resend-resident");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: dir + name + ".png" });
}

const cards = (page: Page, text: string | RegExp) => page.getByRole("status").filter({ hasText: text });

test("send that to Bugfix delivers the lost words to the running resident as a voice request", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const run = await launch(daemon, await setupBugfix(page, daemon), "resend-resident-launch");
  const { deliveries } = await residentSession(daemon);
  const before = (await deliveries()).length;

  await test.step("addressed by name, the resident receives a voice request", async () => {
    await sayAccepted(daemon, "Bugfix, what changed in the build?");
    await expect.poll(async () => (await deliveries()).length, { timeout: 30_000 }).toBe(before + 1);
  });
  const addressed = (await deliveries()).at(-1)!;
  expect(addressed).toMatchObject({ channel: "voice", resident_run_id: run.id });
  expect(addressed.request_id).toMatch(/^voice:/u);
  expect(addressed.answer_policy).not.toBeNull();

  await test.step("words nobody received are resent to Bugfix with the same answer policy", async () => {
    await sayAccepted(daemon, "what failed in the last run?");
    await sayAccepted(daemon, "send that to Bugfix");
    await expect(cards(page, "Resend to")).toContainText("what failed in the last run?");
    await expect(cards(page, /Sent to|Queued for/u).filter({ hasText: "resent" })).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await deliveries()).length, { timeout: 30_000 }).toBe(before + 2);
  });
  const resent = (await deliveries()).at(-1)!;
  expect(resent).toMatchObject({ channel: "voice", answer_policy: addressed.answer_policy, resident_run_id: run.id });
  expect(resent.request_id).toMatch(/^voice:/u);

  await test.step("a message typed in its composer, not recalled from speech, stays typed", async () => {
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: '"Bugfix"', exact: true }).click();
    const composer = page.locator(".console-detail").getByPlaceholder(/^Reply to this session/u);
    await composer.fill("list the open bugs");
    await composer.press("Enter");
    await expect.poll(async () => (await deliveries()).length, { timeout: 30_000 }).toBe(before + 3);
  });
  const typed = (await deliveries()).at(-1)!;
  expect(typed).toMatchObject({ channel: "typed", answer_policy: null, resident_run_id: run.id });
  expect(typed.request_id).toMatch(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u);
});

test("words a stopped resident missed reach it by voice when resent after its relaunch from the card", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await setupBugfix(page, daemon);
  await sayAccepted(daemon, "Bugfix, what failed in the last run?");
  const card = cards(page, "isn't running");
  await expect(card).toContainText("Nothing was sent");
  await card.getByRole("button", { name: /^Relaunch/u }).click();
  const { deliveries } = await residentSession(daemon);
  const before = (await deliveries()).length;

  await sayAccepted(daemon, "send that to Bugfix");
  await expect(cards(page, "Resend to")).toContainText("what failed in the last run?");
  await expect.poll(async () => (await deliveries()).length, { timeout: 30_000 }).toBe(before + 1);
  const resent = (await deliveries()).at(-1)!;
  expect(resent.channel).toBe("voice");
  expect(resent.request_id).toMatch(/^voice:/u);
  expect(resent.answer_policy).not.toBeNull();
});

speaking("a resend queued behind the resident's turn, recalled into its composer and edited, is a voice request whose answer plays", async ({ dashboard: page, daemon }) => {
  speaking.setTimeout(180_000);
  const profile = await setupBugfix(page, daemon);
  const speaker = await beSpeaker(daemon);
  await openVoiceTab(page, "Spoken replies", daemon.baseURL);
  const replies = page.getByRole("region", { name: "Spoken replies" });
  await replies.getByRole("button", { name: /^Download/u }).click();
  await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.", { timeout: 30_000 });
  const run = await launch(daemon, profile, "resend-resident-recall");
  const { sessionId, deliveries } = await residentSession(daemon);
  // The resident is mid-turn, so the resend waits in its queue.
  await api(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/send`, { text: "E2E_HOLD_TURN_UNTIL_RELEASED", submit: true });
  await expect.poll(async () => (await api<Session[]>(daemon, "/api/sessions")).find(s => s.id === sessionId)?.state,
    { timeout: 30_000 }).toBe("working");
  const before = (await deliveries()).length;

  await expect((await speaker.say("what is the fixture build status?")).ok).toBe(true);
  await expect((await speaker.say("send that to Bugfix")).ok).toBe(true);
  await expect(cards(page, /Queued (behind|for)/u).filter({ hasText: "resent" })).toBeVisible({ timeout: 15_000 });

  await page.goto(daemon.baseURL);
  // While Voice is on the rail names the resident by its reference name.
  await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: '"Bugfix"', exact: true }).click();
  const conversation = page.locator(".console-detail");
  const composer = conversation.getByPlaceholder(/^Reply to this session/u);
  await expect(conversation.locator(".pending-turn").getByText("what is the fixture build status?", { exact: true })).toBeVisible();
  await composer.press("ArrowUp");
  await expect(composer).toHaveValue("what is the fixture build status?");
  // Edited or not, a recalled spoken message is still the operator's voice request.
  await composer.press("End");
  await composer.pressSequentially(" Include the logs.");
  // The conversation's reply box sends through /inject, naming the row it recalled.
  const injected = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/inject"));
  await composer.press("Enter");
  expect((await injected).postDataJSON()).toMatchObject({ text: "what is the fixture build status? Include the logs.", recalledTurnId: expect.stringMatching(/^voice:/u) });
  const edited = conversation.locator(".pending-turn").filter({ hasText: "what is the fixture build status? Include the logs." });
  await expect(edited).toBeVisible();
  await expect(edited.getByText("Spoken", { exact: true })).toBeVisible();
  await evidence(conversation, "recalled-edited-spoken-queued");
  writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");

  await expect.poll(async () => (await deliveries()).length, { timeout: 30_000 }).toBe(before + 1);
  const resent = (await deliveries()).at(-1)!;
  expect(resent).toMatchObject({ channel: "voice", resident_run_id: run.id });
  expect(resent.request_id).toMatch(/^voice:/u);
  expect(resent.answer_policy).not.toBeNull();
  // The resident's spoken_reply found this delivered voice request, staged its final, and it played.
  await expect.poll(() => withDaemonDb(daemon, db => db.prepare(`SELECT reply_kind FROM operator_request_deliveries
    WHERE request_id = ? AND final_record_id IS NOT NULL AND staged_at IS NOT NULL`).get(resent.request_id)), { timeout: 30_000 })
    .toEqual({ reply_kind: "information" });
  await expect.poll(() => heardLine(speaker.lastAudio), { timeout: 20_000 }).toBe("The build passed.");
  await evidence(conversation, "recalled-resend-answered");
  await speaker.exit();
});

test("a queued resend edited back into the Action Bar send box goes out through /send as a voice request", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const run = await launch(daemon, await setupBugfix(page, daemon), "resend-resident-action-bar");
  const { sessionId, deliveries } = await residentSession(daemon);
  await api(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/send`, { text: "E2E_HOLD_TURN_UNTIL_RELEASED", submit: true });
  await expect.poll(async () => (await api<Session[]>(daemon, "/api/sessions")).find(s => s.id === sessionId)?.state,
    { timeout: 30_000 }).toBe("working");
  const before = (await deliveries()).length;

  await sayAccepted(daemon, "what failed in the last run?");
  await sayAccepted(daemon, "send that to Bugfix");
  await expect(cards(page, /Queued (behind|for)/u).filter({ hasText: "resent" })).toBeVisible({ timeout: 15_000 });

  // The console hands its Send shortcut to the transcript. Mount the real Action Bar fallback
  // without that owner, as the voice-indicator and spoken-announcement specs do.
  const dev = await startDevDashboard(daemon);
  try {
    await page.goto(dev.origin);
    const fixture = fileURLToPath(new URL("../fixtures/voice-action-bar-mount.tsx", import.meta.url));
    await page.evaluate(async path => (await import(/* @vite-ignore */ "/@fs" + path)).mountFallback(), fixture);
    const message = page.getByPlaceholder("Message to send…", { exact: true });
    const sendBox = page.locator(".compose").filter({ has: message });
    const queued = sendBox.locator(".compose-pending").filter({ hasText: "what failed in the last run?" });
    await queued.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(message).toHaveValue("what failed in the last run?");
    await message.press("End");
    await message.pressSequentially(" Include the logs.");
    const sent = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/send"));
    await message.press("Enter");
    expect((await sent).postDataJSON()).toMatchObject({ text: "what failed in the last run? Include the logs.", recalledTurnId: expect.stringMatching(/^voice:/u) });
    await expect(sendBox.locator(".compose-pending").filter({ hasText: "what failed in the last run? Include the logs." })).toBeVisible();
  } finally {
    dev.stop();
  }
  writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");

  await expect.poll(async () => (await deliveries()).length, { timeout: 30_000 }).toBe(before + 1);
  const resent = (await deliveries()).at(-1)!;
  expect(resent).toMatchObject({ channel: "voice", resident_run_id: run.id });
  expect(resent.request_id).toMatch(/^voice:/u);
  expect(resent.answer_policy).not.toBeNull();
});
