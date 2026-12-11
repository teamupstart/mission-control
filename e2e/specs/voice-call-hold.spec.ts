import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import type { Session } from "../../src/shared/types.ts";
import type { CallHoldList } from "../../src/shared/voice-call-holds.ts";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test as base } from "../fixtures/test.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { beSpeaker, enableVoice, startModelServer, voiceToken, type ModelServer } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// Spoken replies held during a call (`voice-spoken-replies` preview): a call reported the way the
// desktop shell reports it holds every line a session would speak, the held list in Settings >
// Voice > Recently heard shows the call and after-call states, and Play all plays them oldest
// first through the supervised fixture listener. The tray popover renders the same panel; its
// Electron check is in `desktop-voice-tray.spec.ts`.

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

/** What the fake listener last played: the voice and line synthesis was asked for. */
function heard(audio: Uint8Array | null): { voice: string; text: string } | null {
  if (!audio) return null;
  const raw = Buffer.from(audio).toString("latin1");
  const at = raw.lastIndexOf(SYNTH_TAG);
  return at < 0 ? null : JSON.parse(Buffer.from(audio.subarray(at + SYNTH_TAG.length)).toString("utf8"));
}

async function capture(target: Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-call-hold");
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

/** The desktop shell's call detection, as its shell reports: renewed while the call lasts. */
function callDetector(daemon: DaemonHandle) {
  let renew: ReturnType<typeof setInterval> | undefined;
  const report = async (callActive: boolean) => {
    const response = await fetch(daemon.baseURL + "/voice/shell-report", { method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
      body: JSON.stringify({ callActive, reportedAtHostUs: voiceHostTimeUs() }) });
    expect(response.ok, await response.text()).toBe(true);
  };
  // A renewal runs outside any awaited step, so its first failure is kept and thrown from `end`.
  let renewalFailure: unknown;
  return {
    async start() {
      await report(true);
      renew = setInterval(() => void report(true).catch(error => { renewalFailure ??= error; }), 4000);
    },
    async end() {
      clearInterval(renew);
      renew = undefined;
      await report(false);
      if (renewalFailure) throw renewalFailure;
    },
    stop() { clearInterval(renew); },
  };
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

test("a call holds spoken replies silently, the held list shows the call and after-call states, and Play all plays them oldest first", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  const call = callDetector(daemon);
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    const hold = replies.getByRole("group", { name: "During a call" }).getByRole("checkbox", { name: "Hold spoken replies during calls" });
    await expect(hold).toBeChecked();
    await expect(replies.getByRole("group", { name: "During a call" })).toContainText("Nothing is spoken while a call is detected.");
    await replies.getByRole("button", { name: /^Download/ }).click();
    await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.", { timeout: 30_000 });
    const steve = await runningAgent(page, daemon, "Steve");

    // A call with nothing held shows the hold while it lasts and leaves nothing behind.
    await openVoiceTab(page, "Recently heard");
    const held = page.getByRole("region", { name: "Held replies" });
    await expect(held).toBeHidden();
    await call.start();
    await expect(held).toContainText("Voice playback held");
    await expect(held).toContainText("nothing held yet");
    await call.end();
    await expect(held).toBeHidden();

    await call.start();
    await expect(held).toContainText("Voice playback held");
    await postReport(daemon, steve, "Build status");
    await expect(held.getByRole("listitem")).toHaveCount(1);
    await fileQuestion(page, daemon, steve, "Which tests should run?");
    const rows = held.getByRole("listitem");
    await expect(rows).toHaveCount(2);
    await expect(held).toContainText("Call detected. Agents will not speak; replies wait here.");
    await expect(held).toContainText(/Held since \d{1,2}:\d{2}.* - 2 replies, about 0:0\d to play/);
    await expect(rows.nth(0)).toContainText("Steve");
    await expect(rows.nth(0)).toContainText("Update");
    await expect(rows.nth(0)).toContainText("I published “Build status” in your inbox.");
    await expect(rows.nth(1)).toContainText("Needs you");
    await expect(rows.nth(1)).toContainText("I need your answer in the inbox: Which tests should run.");
    await expect(rows.nth(1).locator(".held-chip")).toHaveClass(/is-need/);
    for (const row of [rows.nth(0), rows.nth(1)]) await expect(row.getByRole("button", { name: /^Play the / })).toBeDisabled();
    await expect(held.getByRole("button", { name: "Play all" })).toBeDisabled();
    await expect(held).toContainText("Play is paused during the call");
    await expect(held.getByRole("button", { name: "Clear all" })).toHaveCount(0);
    expect(speaker.audioCount, "nothing is spoken during the call").toBe(0);
    await capture(held, "during-call");
    await capture(page.getByRole("tabpanel", { name: "Recently heard" }), "settings-recently-heard-during-call");

    // The call ends: nothing plays on its own.
    await call.end();
    await expect(held).toContainText("Call ended");
    await expect(held).toContainText("Nothing played on its own. Play what you want, or clear the list.");
    await expect(held).toContainText(/2 held replies, about 0:0\d/);
    await expect(held).toContainText("Oldest first");
    await expect(held.getByRole("button", { name: "Play all" })).toBeEnabled();
    await expect(rows.nth(0).getByRole("button", { name: "Play the update from Steve" })).toBeEnabled();
    const after = await api<CallHoldList>(daemon, "/api/voice/held");
    expect([after.summary.active, after.summary.unread, after.summary.playing]).toEqual([false, 2, null]);
    expect(speaker.audioCount, "the end of the call plays nothing").toBe(0);
    await capture(held, "after-call");

    // Play all: oldest first, in Steve's own voice, one line after the other.
    const identity = await api<{ voiceId: string }>(daemon, `/api/voice/speakers?session=${encodeURIComponent(steve.id)}`);
    await held.getByRole("button", { name: "Play all" }).click();
    await expect.poll(() => speaker.playing, { timeout: 20_000 }).toBe(true);
    expect(heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: "I published “Build status” in your inbox." });
    await expect(rows.nth(0)).toContainText("playing");
    await expect(held.getByRole("button", { name: "Stop" })).toBeVisible();
    await speaker.end();
    await expect.poll(() => heard(speaker.lastAudio)?.text, { timeout: 20_000 }).toBe("I need your answer in the inbox: Which tests should run.");
    await expect.poll(() => speaker.playing).toBe(true);
    await speaker.end();
    await expect(held).toContainText("Every held reply was played or marked read.");
    await expect(held.getByRole("button", { name: "Play all" })).toBeDisabled();
    await expect(rows.nth(0)).toContainText("read");

    await held.getByRole("button", { name: "Clear all" }).click();
    await expect(held).toBeHidden();
  } finally {
    call.stop();
    await speaker.exit();
  }
});

test("Mark read empties the count without playing, and the next call drops what was read", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  let speakerRunning = true;
  const call = callDetector(daemon);
  try {
    const steve = await runningAgent(page, daemon, "Steve");
    // The panel's first read of the list fails: it says so and offers Retry instead of loading forever.
    let failRead = true;
    await page.route(url => url.pathname === "/api/voice/held", async route => {
      if (failRead && route.request().method() === "GET") return route.fulfill({ status: 503, json: { error: "unavailable" } });
      return route.continue();
    });
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const held = page.getByRole("region", { name: "Held replies" });
    await call.start();
    await fileQuestion(page, daemon, steve, "Ship today?");
    await expect(held).toContainText("Could not read the held replies.");
    failRead = false;
    await held.getByRole("button", { name: "Retry" }).click();
    await expect(held.getByRole("listitem")).toHaveCount(1);
    await expect(held).not.toContainText("Could not read the held replies.");
    await call.end();
    await expect(held).toContainText("Call ended");
    // A restarted daemon keeps the list but counts its revisions from zero again. The open panel
    // must take the new daemon's answers, not keep the list it read before the restart. The fixture
    // listener does not outlive its daemon, so it leaves first; holding and Mark read need none.
    expect(speaker.audioCount, "nothing played when the call ended").toBe(0);
    speakerRunning = false;
    await speaker.exit();
    await daemon.shutdown();
    await daemon.restart();
    await expect(held).toContainText("1 held reply, about 0:0", { timeout: 30_000 });
    await held.getByRole("button", { name: "Mark read" }).click();
    await expect(held).toContainText("Every held reply was played or marked read.");
    await expect(held).toContainText("1 reply, all played or read");
    await call.start();
    await expect(held).toContainText("nothing held yet");
    await expect(held.getByRole("listitem")).toHaveCount(0);
    await call.end();
    await expect(held).toBeHidden();
  } finally {
    call.stop();
    if (speakerRunning) await speaker.exit();
  }
});
