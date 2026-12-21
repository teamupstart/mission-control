import type { Page } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import type { CallHoldList } from "../../src/shared/voice-call-holds.ts";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect } from "../fixtures/test.ts";
import { api, capture, enable, heard, prepare, replyState, send, test } from "../fixtures/voice-replies.ts";
import { runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { beSpeaker, enableVoice, voiceToken } from "../fixtures/voice.ts";
import { downloadSpeakerVoices, openVoiceTab } from "../fixtures/voice-settings.ts";

// Mute spoken replies during calls and Hold muted replies for after the call (`voice-spoken-replies`
// preview). Three states: play (muting off, everything speaks during a call as outside one), mute
// (nothing speaks, nothing is kept) and hold (nothing speaks, every line waits for after the call).
// Play plus queue is not a state. A call is reported the way the desktop shell reports it, and the
// fixture listener stands in for the speakers, so nothing real is spoken or listened to.

async function shellReport(daemon: DaemonHandle, callActive: boolean) {
  const response = await fetch(daemon.baseURL + "/voice/shell-report", { method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
    body: JSON.stringify({ callActive, reportedAtHostUs: voiceHostTimeUs() }) });
  expect(response.ok, await response.text()).toBe(true);
}

/** A call kept alive the way the shell keeps one: renewed while it lasts, since a report lapses. */
function callDetector(daemon: DaemonHandle) {
  let renew: ReturnType<typeof setInterval> | undefined;
  // A renewal runs outside any awaited step, so its first failure is kept and thrown from `end`: a lapsed call must never pass as detected.
  let renewalFailure: unknown;
  return {
    async start() {
      await shellReport(daemon, true);
      renew = setInterval(() => void shellReport(daemon, true).catch(error => { renewalFailure ??= error; }), 4000);
    },
    async end() {
      clearInterval(renew);
      renew = undefined;
      await shellReport(daemon, false);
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

const MODES = {
  play: { muteDuringCalls: false, holdDuringCalls: false },
  mute: { muteDuringCalls: true, holdDuringCalls: false },
  hold: { muteDuringCalls: true, holdDuringCalls: true },
} as const;
const setMode = (daemon: DaemonHandle, mode: keyof typeof MODES) =>
  api(daemon, "/api/voice/config", { spokenReplies: MODES[mode] }, "PUT");
const saved = async (daemon: DaemonHandle) => {
  const { spokenReplies } = (await api<{ config: { spokenReplies: { muteDuringCalls: boolean; holdDuringCalls: boolean } } }>(daemon, "/api/voice/config")).config;
  return [spokenReplies.muteDuringCalls, spokenReplies.holdDuringCalls];
};
const during = (page: Page) => page.getByRole("region", { name: "Spoken replies" }).getByRole("group", { name: "During a call" });

test("Settings > Voice offers mute, mute and hold, or play, and never play with queueing", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  await openVoiceTab(page, "Spoken replies", daemon.baseURL);
  const group = during(page);
  const mute = group.getByRole("checkbox", { name: "Mute spoken replies during calls" });
  const hold = group.getByRole("checkbox", { name: "Hold muted replies for after the call" });
  const note = group.getByRole("note");

  // New install: mute and hold, which is how calls behaved before the setting was split.
  await expect(mute).toBeChecked();
  await expect(hold).toBeChecked();
  await expect(hold).toBeEnabled();
  await expect(note).toHaveCount(0);
  await expect(group).toContainText("Nothing is spoken while a call is detected.");
  await capture("voice-call-mute-setting", group, "mute-and-hold");

  // Mute without queueing.
  await hold.click();
  await expect(hold).not.toBeChecked();
  await expect.poll(() => saved(daemon)).toEqual([true, false]);
  await expect(group).toContainText("Off, those lines are not kept; replies still file in the inbox as text.");
  await capture("voice-call-mute-setting", group, "mute-only");

  // Play: the second control is disabled and says why, and the note warns that the call can hear replies.
  await mute.click();
  await expect(mute).not.toBeChecked();
  await expect.poll(() => saved(daemon)).toEqual([false, false]);
  await expect(hold).toBeDisabled();
  await expect(hold).not.toBeChecked();
  await expect(group).toContainText("Needs muting during calls. Replies that play during a call are not kept for later.");
  await expect(note).toHaveText("Replies play through your speakers and may be heard on the call. Headphones are a good idea.");
  await expect(group).toContainText("Replies play during a call exactly as they do any other time.");
  await capture("voice-call-mute-setting", group, "play");

  // Muting back on never turns the hold on by itself, whatever it was before playing: holding stores spoken words.
  await mute.click();
  await expect(mute).toBeChecked();
  await expect.poll(() => saved(daemon)).toEqual([true, false]);
  await expect(hold).toBeEnabled();
  await expect(hold).not.toBeChecked();
  await expect(note).toHaveCount(0);
  await hold.click();
  await expect(hold).toBeChecked();
  await expect.poll(() => saved(daemon)).toEqual([true, true]);
  // From mute and hold, off and on again keeps nothing: the hold has to be chosen again.
  await mute.click();
  await expect(mute).not.toBeChecked();
  await expect.poll(() => saved(daemon)).toEqual([false, false]);
  await mute.click();
  await expect(mute).toBeChecked();
  await expect.poll(() => saved(daemon)).toEqual([true, false]);
  await expect(hold).not.toBeChecked();
  // The state survives a reload, and so does that rule: reload in play, then mute back on.
  await mute.click();
  await expect(mute).not.toBeChecked();
  await page.reload();
  await openVoiceTab(page, "Spoken replies");
  await expect(mute).not.toBeChecked();
  await expect(hold).toBeDisabled();
  await expect(note).toBeVisible();
  await mute.click();
  await expect(mute).toBeChecked();
  await expect.poll(() => saved(daemon)).toEqual([true, false]);
  await expect(hold).not.toBeChecked();
  await mute.click();
  await expect(mute).not.toBeChecked();
  await expect.poll(() => saved(daemon)).toEqual([false, false]);

  // A write that asks for both is refused by the daemon too, with nothing stored.
  const refused = await fetch(daemon.baseURL + "/api/voice/config", { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ spokenReplies: { holdDuringCalls: true } }) });
  expect(refused.status).toBe(409);
  expect(await saved(daemon)).toEqual([false, false]);
});

test("a call plays replies when muting is off, silences them when it is on, and keeps them only while holding", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  const call = callDetector(daemon);
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    await downloadSpeakerVoices(page);
    const steve = await runningAgent(page, daemon, "Steve");
    const held = async () => (await api<CallHoldList>(daemon, "/api/voice/held")).lines;

    // Mute without queueing: nothing is heard and nothing is kept; the daemon says which setting did it.
    await setMode(daemon, "mute");
    await call.start();
    await postReport(daemon, steve, "Muted report");
    await expect.poll(() => daemon.readLog()).toMatch(/\[voice\] call mute started reason=call-started setting=on/u);
    await expect.poll(() => daemon.readLog()).toMatch(/\[voice\] call detected muting=yes holding=no muteSetting=on holdSetting=off /u);
    await page.waitForTimeout(3000);
    expect(speaker.audioCount, "muted: nothing is spoken during the call").toBe(0);
    expect(await held(), "muted: nothing is kept").toHaveLength(0);
    await call.end();
    await page.waitForTimeout(1000);
    expect(speaker.audioCount, "muted: the end of the call plays nothing").toBe(0);

    // Hold: nothing is heard, the line waits for after the call.
    await setMode(daemon, "hold");
    await call.start();
    await postReport(daemon, steve, "Held report");
    await expect.poll(async () => (await held()).map(line => line.text)).toEqual(["I published “Held report” in your inbox."]);
    expect(speaker.audioCount, "held: nothing is spoken during the call").toBe(0);
    await call.end();

    // Play: the very same call speaks the report through the speakers, and keeps nothing.
    await setMode(daemon, "play");
    await call.start();
    await expect.poll(() => daemon.readLog()).toMatch(/\[voice\] call mute ended reason=call-ended /u);
    expect(daemon.readLog().match(/\[voice\] call mute started/gu)?.length, "playing starts no mute").toBe(2);
    await postReport(daemon, steve, "Spoken report");
    await expect.poll(() => speaker.playing, { timeout: 30_000 }).toBe(true);
    expect(heard(speaker.lastAudio)?.text).toBe("I published “Spoken report” in your inbox.");
    expect(await held(), "played: the earlier held line stays, nothing new is added").toHaveLength(1);
    await speaker.end();

    // Play also plays a line held earlier, during the call, from Recently heard.
    await openVoiceTab(page, "Recently heard");
    const panel = page.getByRole("region", { name: "Held replies" });
    await expect(panel).toContainText("1 held reply");
    await expect(panel).toContainText("Call detected, and replies play during calls.");
    const play = panel.getByRole("button", { name: "Play the update from Steve" });
    await expect(play).toBeEnabled();
    await expect(panel.getByRole("button", { name: "Play all" })).toBeEnabled();
    await capture("voice-call-mute-setting", panel, "held-playable-during-call");
    await play.click();
    await expect.poll(() => speaker.playing, { timeout: 30_000 }).toBe(true);
    expect(heard(speaker.lastAudio)?.text).toBe("I published “Held report” in your inbox.");
    await speaker.end();
    await call.end();

    // Muting turned back on during a call: the held list says play is paused, not held.
    await setMode(daemon, "mute");
    await call.start();
    await expect(panel).toContainText("Voice playback muted");
    await expect(panel).toContainText("new replies are not kept");
    await expect(panel.getByRole("button", { name: "Play all" })).toBeDisabled();
    await capture("voice-call-mute-setting", panel, "held-paused-while-muted");
    await call.end();
  } finally {
    call.stop();
    await speaker.exit();
  }
});

test("a direct answer, a start line and a stored reply's Play follow the call setting through the real producers", async ({ dashboard: page, daemon }) => {
  test.setTimeout(600_000);
  await enable(daemon);
  // These requests are typed and a muted call speaks no cue for them, so every request must file: scope "all".
  await api(daemon, "/api/voice/config", { spokenReplies: { replyScope: "all", workStarted: true } }, "PUT");
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  const call = callDetector(daemon);
  const spoken: string[] = [];
  /** Let the listener finish whatever it is playing and say what it played, until it has nothing more. */
  const drain = async () => {
    for (let i = 0; i < 5; i++) {
      try { await expect.poll(() => speaker.playing, { timeout: i === 0 ? 45_000 : 20_000 }).toBe(true); } catch { return; }
      spoken.push(heard(speaker.lastAudio)?.text ?? "?");
      await speaker.end();
    }
  };
  try {
    const { session } = await prepare(page, daemon);
    const held = async () => (await api<CallHoldList>(daemon, "/api/voice/held")).lines;
    const playable = (id: string) => api<{ unavailable: string | null }>(daemon, "/api/voice/replies/" + encodeURIComponent(id) + "/play");

    // Play: the call hears the direct answer and the start line, in the speaker's voice. Start, final and answer lines of every mode are also
    // asserted through the real producers in test/voice-call-hold-direct-answers.test.ts.
    await setMode(daemon, "play");
    await call.start();
    const answered = await send(daemon, session, "Did the probe pass? This is the spoken adapter probe. Answer aloud.");
    await drain();
    expect(spoken, "play: the direct answer is spoken during the call").toContain("The probe passed.");
    // Mute without queueing: nothing is spoken, nothing is kept, and the answer is filed in the inbox as text.
    await setMode(daemon, "mute");
    const audio = speaker.audioCount;
    const muted = await send(daemon, session, "Did the probe pass? This is the spoken adapter probe. Answer aloud.");
    await expect.poll(() => replyState(daemon, muted), { timeout: 120_000 }).toBe("filed");
    expect(speaker.audioCount, "mute: nothing is spoken during the call").toBe(audio);
    expect(await held(), "mute: nothing is kept").toHaveLength(0);
    // The operator's own Play of that stored reply is refused while the call mutes, and says why.
    expect((await playable(muted)).unavailable).toBe("A call is in progress and Mute spoken replies during calls is on.");
    const refused = await page.request.post(daemon.baseURL + "/api/voice/replies/" + encodeURIComponent(muted) + "/play");
    expect(refused.status()).toBe(409);
    expect(speaker.audioCount).toBe(audio);

    // Back to play, call still on: the same stored reply plays through the speakers.
    await setMode(daemon, "play");
    await expect.poll(async () => (await playable(muted)).unavailable, { timeout: 15_000 }).toBeNull();
    const played = await page.request.post(daemon.baseURL + "/api/voice/replies/" + encodeURIComponent(muted) + "/play");
    expect(played.ok(), await played.text()).toBe(true);
    await expect.poll(() => speaker.playing, { timeout: 30_000 }).toBe(true);
    expect(heard(speaker.lastAudio)?.text).toBe("The probe passed.");
    await speaker.end();
    // The task request comes last: its probe leaves the agent waiting on an inbox question.
    const worked = await send(daemon, session, "Fix CI for the spoken adapter probe. Answer aloud.");
    spoken.length = 0;
    await drain();
    expect(spoken, "play: the start line of a task is spoken during the call").toContain("I\u2019m on it.");
    expect(await held(), "play keeps nothing").toHaveLength(0);

    void answered; void worked;
    await call.end();
  } finally {
    call.stop();
    await speaker.exit();
  }
});

test("a spoken focus confirms aloud during a call that plays and stays silent during a call that mutes", async ({ dashboard: page, daemon }) => {
  test.setTimeout(300_000);
  await setupCards(page, daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  // Listening stays on during the call, so the voice command is heard and the focus line is possible.
  await api(daemon, "/api/voice/config", { autoMuteDuringCalls: false }, "PUT");
  const speaker = await beSpeaker(daemon);
  const call = callDetector(daemon);
  const reply = page.getByPlaceholder(/^Reply to this session/);
  const focus = async () => {
    await page.locator("body").click({ position: { x: 1, y: 1 } });
    expect((await (await speaker.say("focus Steve")).json()).accepted).toBe(true);
    await expect(reply).toBeFocused();
  };
  try {
    await runningAgent(page, daemon, "Steve");
    // Play: the call hears who was focused.
    await setMode(daemon, "play");
    await call.start();
    const before = speaker.acceptedStarts;
    await focus();
    await expect.poll(() => speaker.acceptedStarts, { timeout: 30_000 }).toBe(before + 1);
    await expect.poll(() => speaker.playing).toBe(false);
    await call.end();

    // Mute: the same focus works and says nothing.
    await setMode(daemon, "mute");
    await call.start();
    const muted = speaker.acceptedStarts;
    await focus();
    await page.waitForTimeout(4000);
    expect(speaker.acceptedStarts, "muted: the focus line is silent during the call").toBe(muted);
    await call.end();

    // The call ends: the next focus speaks again, even with muting on.
    await focus();
    await expect.poll(() => speaker.acceptedStarts, { timeout: 30_000 }).toBe(muted + 1);
  } finally {
    call.stop();
    await speaker.exit();
  }
});

test("with Spoken inbox announcements off the mute switch is still offered, and it decides whether a call silences a sample", async ({ dashboard: page, daemon }) => {
  test.setTimeout(300_000);
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: false }, "PUT");
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  const call = callDetector(daemon);
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    // The shared helper waits on Announcements, which is not offered with the preview off: download from Playback and wait for the model.
    await page.getByRole("region", { name: "Spoken replies" }).getByRole("button", { name: /^Download/ }).click();
    await expect(page.getByRole("region", { name: "Spoken replies" }).getByRole("button", { name: /^Download/ })).toHaveCount(0, { timeout: 60_000 });
    const group = during(page);
    const mute = group.getByRole("checkbox", { name: "Mute spoken replies during calls" });
    // Only the hold needs the preview: no spoken replies are made without it, so none can be held.
    await expect(mute).toBeChecked();
    await expect(group.getByRole("checkbox", { name: "Hold muted replies for after the call" })).toBeDisabled();
    await expect(group).toContainText("Needs Spoken inbox announcements. With it off, no spoken replies are made, so there is nothing to hold.");
    const audition = () => page.request.post(daemon.baseURL + "/api/voice/speech/audition");

    // Muting is on by default, so a call refuses a sample, with no preview to say why from.
    await call.start();
    const refused = await audition();
    expect(refused.status()).toBe(409);
    expect((await refused.json()).error).toBe("call_active");
    await call.end();

    // Turning it off from the switch lets the same call play it.
    await mute.click();
    await expect(mute).not.toBeChecked();
    await expect.poll(() => saved(daemon)).toEqual([false, false]);
    await call.start();
    const allowed = await audition();
    expect(allowed.ok(), await allowed.text()).toBe(true);
    await expect.poll(() => speaker.playing, { timeout: 30_000 }).toBe(true);
    await speaker.end();
    await call.end();
  } finally {
    call.stop();
    await speaker.exit();
  }
});
