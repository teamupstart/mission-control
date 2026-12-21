import type { Page } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import { CALL_HOLD_LIMIT, type CallHoldList } from "../../src/shared/voice-call-holds.ts";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect } from "../fixtures/test.ts";
import type { VoiceState } from "../../src/shared/voice.ts";
import { EXTENDED_PROBE_ANSWER } from "../fixtures/spoken-reply-probe.mjs";
import { api, capture, heard, setFlag, test } from "../fixtures/voice-replies.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { beSpeaker, beVoiceShortcut, enableVoice, voiceToken } from "../fixtures/voice.ts";
import { downloadSpeakerVoices, openVoiceTab } from "../fixtures/voice-settings.ts";

// Spoken replies held during a call (`voice-spoken-replies` preview): a call reported the way the
// desktop shell reports it holds every line a session would speak, the held list in Settings >
// Voice > Recently heard shows the call and after-call states, and Play all plays them oldest
// first through the supervised fixture listener. The tray popover renders the same panel; its
// Electron check is in `desktop-voice-tray.spec.ts`.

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
    const during = replies.getByRole("group", { name: "During a call" });
    await expect(during.getByRole("checkbox", { name: "Mute spoken replies during calls" })).toBeChecked();
    await expect(during.getByRole("checkbox", { name: "Hold muted replies for after the call" })).toBeChecked();
    await expect(during).toContainText("Nothing is spoken while a call is detected.");
    await downloadSpeakerVoices(page);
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
    await capture("voice-call-hold", held, "during-call");
    await capture("voice-call-hold", page.getByRole("tabpanel", { name: "Recently heard" }), "settings-recently-heard-during-call");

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
    await capture("voice-call-hold", held, "after-call");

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

test("Push-to-talk shows held replies across Voice tabs without a tray and replays an Extended answer in parts", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await setFlag(daemon, "voice-spoken-replies", true);
  await setFlag(daemon, "voice-answer-length", true);
  await api(daemon, "/api/voice/config", { listeningMode: "push-to-talk", spokenReplies: { answerLength: "extended" } }, "PUT");
  const speaker = await beSpeaker(daemon, { audioParts: true });
  const state = async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state;
  const shortcut = await beVoiceShortcut(daemon, await state());
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    await downloadSpeakerVoices(page);
    await runningAgent(page, daemon, "Finch");
    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat" }, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
    const box = page.getByPlaceholder(/^Reply to this session/);
    await expect(box).toBeEditable();
    await shortcut.call(true);
    await expect.poll(async () => (await state()).callHold).toMatchObject({ active: true, unread: 0 });
    await box.fill("Did the probe pass? This is the spoken adapter probe. Answer aloud.");
    await box.press("Enter");
    await expect.poll(async () => (await state()).callHold, { timeout: 30_000 }).toMatchObject({ active: true, unread: 1 });
    const during = await api<CallHoldList>(daemon, "/api/voice/held");
    expect(during.lines.map(line => line.text)).toEqual([EXTENDED_PROBE_ANSWER]);
    // The voice state's summary adds what only it knows: a call is detected and it mutes.
    expect((await state()).callHold).toEqual({ ...during.summary, call: true, muting: true });
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const link = page.getByRole("status", { name: "Voice mode" }).getByRole("button", { name: /Held replies/ });
    await expect(link).toContainText("1 held");
    await expect(link).toHaveAccessibleDescription("View held replies in Recently heard");
    await link.hover();
    await expect(page.locator(".tooltip").filter({ hasText: "View held replies in Recently heard" })).toBeVisible();
    await capture("voice-call-hold", page.locator(".voice-mode-line"), "settings-hold-link");
    await link.click();
    const held = page.getByRole("region", { name: "Held replies" });
    await expect(held).toBeInViewport();
    await expect(held).toContainText(EXTENDED_PROBE_ANSWER);
    await expect(held.getByRole("button", { name: "Play all" })).toBeDisabled();
    await shortcut.call(false);
    await openVoiceTab(page, "Listening");
    await expect(link).toContainText("1 to play");
    expect(speaker.audioCount).toBe(0);
    await page.keyboard.press("Meta+k");
    await page.getByRole("combobox", { name: "Search everything" }).fill("held replies");
    await page.getByRole("option", { name: /^Recently heard, setting/ }).click();
    await expect(held).toContainText("Call ended");
    await expect(held).toBeInViewport();
    await capture("voice-call-hold", held, "extended-after-call");
    await held.getByRole("button", { name: "Play all" }).click();
    await expect.poll(() => speaker.parts.map(part => heard(part.audio)?.text).join(" "), { timeout: 45_000 }).toBe(EXTENDED_PROBE_ANSWER);
    await expect(held).toContainText("Every held reply was played or marked read.");
    await held.getByRole("button", { name: "Clear all" }).click();
    await expect(held).toBeHidden();
  } finally {
    shortcut.stop();
    await speaker.exit();
  }
});

test("a full queue remains reachable from Voice settings after the call with no tray or listener", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await setFlag(daemon, "voice-spoken-replies", true);
  const call = callDetector(daemon);
  try {
    const session = await runningAgent(page, daemon, "Steve");
    await openVoiceTab(page, "Listening", daemon.baseURL);
    const link = page.getByRole("button", { name: /Held replies/ });
    await expect(link).toBeHidden();
    await call.start();
    await expect(link).toContainText("Call detected");
    for (let i = 0; i <= CALL_HOLD_LIMIT; i++) await postReport(daemon, session, "Build " + i);
    await call.end();
    await page.reload();
    await expect(link).toContainText(CALL_HOLD_LIMIT + " to play");
    await link.click();
    const held = page.getByRole("region", { name: "Held replies" });
    await expect(held.getByRole("listitem")).toHaveCount(CALL_HOLD_LIMIT);
    await expect(held.getByRole("note")).toContainText("1 older reply was dropped");
    await expect(held.getByRole("listitem").last()).toContainText("Build " + CALL_HOLD_LIMIT);
    await expect(held.getByRole("button", { name: "Mark read" })).toBeInViewport();
    await capture("voice-call-hold", held, "full-queue");
    await held.getByRole("button", { name: "Mark read" }).click();
    await expect(held).toContainText("Every held reply was played or marked read.");
    await held.getByRole("button", { name: "Clear all" }).click();
    await openVoiceTab(page, "Listening");
    await expect(link).toBeHidden();
  } finally { call.stop(); }
});

test("Recently heard hides the old rows and refetches when a new daemon has the same held revision", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await setFlag(daemon, "voice-spoken-replies", true);
  const session = await runningAgent(page, daemon, "Steve");
  const call = callDetector(daemon);
  try {
    await call.start();
    await postReport(daemon, session, "Original report");
    await call.end();
  } finally { call.stop(); }

  // Both readers start from a persisted list at revision zero. Change its contents only
  // while the fixture daemon is down so no other revision can prompt a refresh.
  await daemon.shutdown();
  await daemon.restart();
  const before = await api<CallHoldList>(daemon, "/api/voice/held");
  await openVoiceTab(page, "Recently heard", daemon.baseURL);
  const held = page.getByRole("region", { name: "Held replies" });
  const rows = held.getByRole("listitem");
  await expect(rows).toContainText("Original report");
  const panel = await held.elementHandle();
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.prepare("UPDATE voice_call_holds SET text = ? WHERE id = ?")
    .run("Replacement report.", before.lines[0]!.id));
  const release = Promise.withResolvers<void>();
  await page.route("**/api/voice/held", async route => {
    await release.promise;
    await route.continue();
  });
  try {
    await daemon.restart();
    const after = await api<CallHoldList>(daemon, "/api/voice/held");
    expect(after.summary.source).not.toBe(before.summary.source);
    expect(after.summary.revision).toBe(before.summary.revision);
    await expect(held).toContainText("Loading…", { timeout: 30_000 });
    expect(await panel.evaluate(node => node.isConnected)).toBe(true);
    await expect(rows).toHaveCount(0);
  } finally { release.resolve(); }
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Replacement report.");
  await expect(held).not.toContainText("Original report");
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
