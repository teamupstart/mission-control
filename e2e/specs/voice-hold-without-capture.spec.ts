import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { HeardEntry } from "../../src/shared/voice-routing.ts";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import { VOICE_HOLD_BLOCK_TEXT, VOICE_HOLD_KEPT_TEXT, VOICE_HOLD_NOT_SENT_GRACE_MS } from "../../src/shared/voice.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { expect, test } from "../fixtures/test.ts";
import { beListener, beVoiceShortcut, listenerDirective, postDirectHold, submitDirectHold } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// The status line says "Listening while held" from the desktop's key-down alone. These holds
// check that what it says is what the daemon authorizes the listener to capture.

async function capture(target: Page | Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-hold-without-capture");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, name + ".png") });
}

/** Dedicated Push-to-talk with Direct push-to-talk, a fixture listener and its desktop shortcut. */
async function dedicatedPushToTalk(page: Page, daemon: DaemonHandle) {
  await setupCards(page, daemon);
  // An unaddressed hold shows its words in a notice only with prefix recovery, as in the other hold specs.
  expect((await page.request.put(daemon.baseURL + "/api/feature-flags", { data: {
    kind: "flag", id: "voice-prefix-recovery", enabled: true,
  } })).ok()).toBe(true);
  const config = await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } });
  expect(config.ok()).toBe(true);
  // Enter Push-to-talk with call auto-mute still saved on by default.
  expect((await config.json()).config.autoMuteDuringCalls).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3" });
  const { state } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
  const shortcut = await beVoiceShortcut(daemon, state);
  await page.goto(daemon.baseURL);
  const status = page.locator(".app > .vi-status-line");
  await expect(status).toContainText("Waiting for hotkey");
  return { status, shortcut, listener, stop: () => { shortcut.stop(); listener.stop(); } };
}

test("a dedicated hold during a call is captured, as the status line says, with call auto-mute saved on", async ({ daemon, dashboard: page }) => {
  const { status, shortcut, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    await shortcut.call(true);
    // Call auto-mute is an Always-on preference: the listener stays armed for the hotkey.
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.grant, { timeout: 5000 }).toEqual(expect.any(String));
    const { localHold } = await listenerDirective(daemon);
    const press = await shortcut.set(true);
    await expect(status).toContainText("Listening while held");
    await expect(status).toContainText("Release to finish");
    await expect.poll(async () => {
      const directive = await listenerDirective(daemon);
      return [directive.capture, directive.revision];
    }).toEqual([true, `${localHold!.grant}:${press}`]);
    await capture(status, "call-hold-listening");
    const release = await shortcut.set(false);
    const words = "Check the build during the call.";
    await submitDirectHold(daemon, localHold!.grant, words, { press, release });
    // No agent answers to a name here, so the hold arrives as an unaddressed message, words intact.
    const notice = page.getByRole("status").filter({ hasText: "Not sent. No recipients are running." });
    await expect(notice).toContainText(words);
    await expect(page.getByRole("status").filter({ hasText: "Voice capture changed" })).toHaveCount(0);
    await shortcut.call(false);
  } finally {
    stop();
  }
});

/** Whether `name` is on the roster now, and running, as the dashboard reads it. */
async function rosterState(page: Page, daemon: DaemonHandle, name: string): Promise<string | null> {
  const { state } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json() as
    { state: { roster: Array<{ name: string; state: string }> } };
  return state.roster.find(entry => entry.name === name)?.state ?? null;
}

// The operator's lost holds (2026-12-16): a task started or finished elsewhere while the key was
// down. The roster change withdrew the hold's grant, and the listener threw away what was said.
test("a hold stays captured and is delivered when a task starts and another finishes while the key is down", async ({ daemon, dashboard: page }) => {
  test.setTimeout(180_000);
  const { status, shortcut, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    const steve = await runningAgent(page, daemon, "Steve");
    await expect.poll(async () => (await listenerDirective(daemon)).roster).toContain("Steve");
    const { localHold } = await listenerDirective(daemon);
    const grant = localHold!.grant;
    const press = await shortcut.set(true);
    await expect(status).toContainText("Listening while held");
    await expect.poll(async () => (await listenerDirective(daemon)).revision).toBe(`${grant}:${press}`);

    // Neither of these is the operator's doing, and neither may end the hold.
    await runningAgent(page, daemon, "Luna");
    await expect.poll(() => rosterState(page, daemon, "Luna")).toBe("running");
    await expect(status).toContainText("Listening while held");
    const completed = await page.request.post(daemon.baseURL + "/api/tasks/" + steve.task!.id + "/complete", { data: { outcome: "Done" } });
    expect(completed.ok(), await completed.text()).toBe(true);
    await expect.poll(() => rosterState(page, daemon, "Steve")).not.toBe("running");
    await expect(status).toContainText("Listening while held");
    await expect(status).not.toContainText("Not listening");
    await capture(status, "roster-change-still-listening");
    const held = await listenerDirective(daemon);
    expect([held.capture, held.localHold?.grant, held.revision]).toEqual([true, grant, `${grant}:${press}`]);

    const release = await shortcut.set(false);
    // From key-up the listener has the new names for the next hold, under the same grant.
    await expect.poll(async () => (await listenerDirective(daemon)).roster).toContain("Luna");
    expect((await listenerDirective(daemon)).localHold?.grant).toBe(grant);
    await submitDirectHold(daemon, grant, "Luna, check the build.", { press, release });
    const card = page.getByRole("status").filter({ hasText: "check the build" });
    await expect(card).toContainText("Luna");
    await expect(card.getByRole("button", { name: "Send now", exact: true })).toBeVisible();
    await capture(card, "roster-change-delivered");
    await expect(page.getByRole("status").filter({ hasText: "Voice capture changed" })).toHaveCount(0);
    expect(daemon.readLog()).not.toMatch(/push-to-talk hold has no capture reason=grant/u);
  } finally {
    stop();
  }
});

test("words for a name that appeared during the hold never follow it to another agent, and stay in Recently heard", async ({ daemon, dashboard: page }) => {
  test.setTimeout(180_000);
  const { status, shortcut, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    const steve = await runningAgent(page, daemon, "Steve");
    const { localHold } = await listenerDirective(daemon);
    const grant = localHold!.grant;
    const press = await shortcut.set(true);
    await expect(status).toContainText("Listening while held");
    // Luna starts while the key is down, so the operator says "Luna, ...".
    const luna = await runningAgent(page, daemon, "Luna");
    await expect.poll(() => rosterState(page, daemon, "Luna")).toBe("running");
    await expect(status).toContainText("Listening while held");
    const release = await shortcut.set(false);

    // Before the hold posts, Luna is renamed and Steve's task takes the name Luna.
    const rename = async (taskId: string, callSign: string) => {
      const response = await page.request.post(daemon.baseURL + "/api/tasks/" + taskId + "/update", { data: { callSign } });
      expect(response.ok(), await response.text()).toBe(true);
    };
    await rename(luna.task!.id, "Orion");
    await rename(steve.task!.id, "Luna");
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.grant).not.toBe(grant);

    const words = "Luna, check the build.";
    expect(await postDirectHold(daemon, grant, words, { press, release })).toEqual({ accepted: false });
    // The agent that took the name is offered nothing; the words wait in Recently heard to be resent.
    const notice = page.getByRole("status").filter({ hasText: words });
    await expect(notice).toContainText("Not sent");
    await expect(notice.getByRole("button", { name: "Send now", exact: true })).toHaveCount(0);
    await capture(notice, "renamed-recipient-words-kept");
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    expect(entries.filter(entry => entry.text === words).map(entry => [entry.rule, entry.outcome, entry.matchedName])).toEqual(
      [["not-sent", "failed", null]]);
    expect(daemon.readLog()).toMatch(new RegExp(`push-to-talk grant (replaced|withdrawn) changed=[^ ]*roster-rebound[^ ]* heldPressUs=none grant=${grant} `, "u"));
  } finally {
    stop();
  }
});

test("words said before an input change ends a hold are kept in Recently heard and can be resent", async ({ daemon, dashboard: page }) => {
  test.setTimeout(120_000);
  const { status, shortcut, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    await runningAgent(page, daemon, "Luna");
    const { localHold } = await listenerDirective(daemon);
    const grant = localHold!.grant;
    const press = await shortcut.set(true);
    await expect.poll(async () => (await listenerDirective(daemon)).capture).toBe(true);

    // The operator changes the input mid-hold, so the microphone must close. The macOS listener ends
    // the hold there and posts what it heard under the withdrawn grant; this fixture does the same.
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { inputDevice: "system-default" } })).ok()).toBe(true);
    await expect(status).toContainText("Not listening");
    await expect(status).toContainText(VOICE_HOLD_BLOCK_TEXT.grant.now);
    await capture(status, "input-change-not-listening");
    // The instruction stays whole on one line, inside the status line's 12 px inset, in a narrow window.
    await page.setViewportSize({ width: 640, height: 720 });
    const hint = status.locator(".vi-action");
    await expect(hint).toHaveText(VOICE_HOLD_BLOCK_TEXT.grant.now);
    const [line, text] = await Promise.all([status.boundingBox(), hint.boundingBox()]);
    expect(text!.x + text!.width).toBeLessThanOrEqual(line!.x + line!.width - 12);
    expect(text!.height).toBeLessThanOrEqual(line!.height);
    await capture(status, "input-change-not-listening-640");
    if (process.env.MC_E2E_EVIDENCE) {
      writeFileSync(join(artifactsDir("voice-hold-without-capture"), "live-instruction-layout.json"),
        JSON.stringify({ viewport: [640, 720], statusLine: line, instruction: text }, null, 2) + "\n");
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    const words = "Luna, check the build.";
    // It ends the capture at the change, while the key is still down.
    expect(await postDirectHold(daemon, grant, words, { press, release: voiceHostTimeUs() })).toEqual({ accepted: false });
    const notice = page.getByRole("status").filter({ hasText: VOICE_HOLD_KEPT_TEXT.grant });
    await expect(notice).toContainText(words);
    await capture(notice, "input-change-words-kept");
    // The longer kept-words sentence wraps inside the notice at either width, and the Recently heard
    // link stays visible inside it. The measurements are kept with the screenshots.
    const layout: object[] = [];
    for (const width of [1280, 640]) {
      await page.setViewportSize({ width, height: 720 });
      const link = notice.getByRole("button", { name: "Recently heard" });
      await expect(link).toBeVisible();
      const detail = notice.getByText(VOICE_HOLD_KEPT_TEXT.grant, { exact: true });
      const [card, button, sentence, lineHeight] = await Promise.all([notice.boundingBox(), link.boundingBox(), detail.boundingBox(),
        detail.evaluate(element => parseFloat(getComputedStyle(element).lineHeight))]);
      expect(button!.x).toBeGreaterThanOrEqual(card!.x);
      expect(button!.x + button!.width).toBeLessThanOrEqual(card!.x + card!.width);
      expect(button!.y + button!.height).toBeLessThanOrEqual(card!.y + card!.height);
      expect(sentence!.x + sentence!.width).toBeLessThanOrEqual(card!.x + card!.width);
      layout.push({ viewport: [width, 720], notice: card, sentence, sentenceLines: Math.round(sentence!.height / lineHeight), recentlyHeardLink: button });
      if (width === 640) await capture(notice, "input-change-words-kept-640");
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    if (process.env.MC_E2E_EVIDENCE) {
      writeFileSync(join(artifactsDir("voice-hold-without-capture"), "kept-notice-layout.json"), JSON.stringify(layout, null, 2) + "\n");
    }
    // The log names what changed and both revisions, never the words.
    const log = daemon.readLog();
    expect(log).toContain(`[voice] push-to-talk grant withdrawn changed=input heldPressUs=${press} grant=${grant} next=none revision=`);
    expect(log).toContain(`[voice] push-to-talk hold has no capture reason=grant pressUs=${press} changed=input grant=${grant} next=none nextRevision=`);
    expect(log).not.toMatch(/check the build/iu);
    if (process.env.MC_E2E_EVIDENCE) {
      // The daemon's own lines for this withdrawal, kept with the screenshots: they carry no words.
      const lines = log.split("\n").filter(line => line.includes("[voice] push-to-talk") || line.includes("[voice] declined"));
      writeFileSync(join(artifactsDir("voice-hold-without-capture"), "input-change-log.txt"), lines.join("\n") + "\n");
    }

    await shortcut.set(false);
    await expect(status).toContainText("Waiting for hotkey");
    // One row for the hold: the listener's post stands in for the daemon's own notice.
    await page.waitForTimeout(VOICE_HOLD_NOT_SENT_GRACE_MS + 500);
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    expect(entries.filter(entry => entry.rule === "not-sent").map(entry => [entry.text, entry.detail])).toEqual(
      [[words, VOICE_HOLD_KEPT_TEXT.grant]]);

    // The kept words reach Luna with the ordinary resend command, said in the next hold.
    const next = (await listenerDirective(daemon)).localHold!.grant;
    expect(next).not.toBe(grant);
    const again = await shortcut.set(true);
    await expect(status).toContainText("Listening while held");
    await submitDirectHold(daemon, next, "Send that to Luna", { press: again, release: await shortcut.set(false) });
    const resent = page.getByRole("status").filter({ hasText: "check the build" })
      .filter({ has: page.getByRole("button", { name: "Send now", exact: true }) });
    await expect(resent).toContainText("Luna");
    await capture(resent, "input-change-resent");
  } finally {
    stop();
  }
});

test("the floating indicator shows the whole instruction for a hold whose capture changed, inside the window", async ({ daemon, dashboard: page }) => {
  const { shortcut, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    await openVoiceTab(page, "On screen", daemon.baseURL);
    await page.getByRole("checkbox", { name: "Floating button" }).check();
    await page.getByRole("checkbox", { name: "Status line" }).uncheck();
    await page.goto(daemon.baseURL);
    const indicator = page.locator(".app > .vi-floating");
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.grant).toEqual(expect.any(String));
    await shortcut.set(true);
    await expect(indicator.getByText("Listening while held", { exact: true })).toBeVisible();
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { inputDevice: "system-default" } })).ok()).toBe(true);
    await expect(indicator.getByText("Not listening", { exact: true })).toBeVisible();
    const hint = indicator.getByText(VOICE_HOLD_BLOCK_TEXT.grant.now, { exact: true });
    await expect(hint).toBeVisible();
    for (const width of [1280, 640]) {
      await page.setViewportSize({ width, height: 720 });
      const [pill, text] = await Promise.all([indicator.boundingBox(), hint.boundingBox()]);
      // One line, inside the pill, and the pill inside the window.
      expect(text!.x + text!.width).toBeLessThanOrEqual(pill!.x + pill!.width);
      expect(text!.height).toBeLessThanOrEqual(pill!.height);
      expect(pill!.x + pill!.width).toBeLessThanOrEqual(width);
      await capture(indicator, `floating-capture-changed-${width}`);
    }
    await shortcut.set(false);
  } finally {
    stop();
  }
});

test("a hold the daemon stops authorizing says Not listening, and key-up leaves a Not sent row in Recently heard", async ({ daemon, dashboard: page }) => {
  const { status, shortcut, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.grant).toEqual(expect.any(String));
    await shortcut.set(true);
    await expect(status).toContainText("Listening while held");
    await expect.poll(async () => (await listenerDirective(daemon)).capture).toBe(true);

    // The input changes while the key is down: the grant this hold was captured under is revoked.
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { inputDevice: "system-default" } })).ok()).toBe(true);
    await expect(status).toContainText("Not listening");
    await expect(status).toContainText(VOICE_HOLD_BLOCK_TEXT.grant.now);
    await expect(status).not.toContainText("Listening while held");
    expect((await listenerDirective(daemon)).capture).toBe(false);
    await capture(status, "revoked-hold-not-listening");

    await shortcut.set(false);
    await expect(status).toContainText("Waiting for hotkey");
    const detail = VOICE_HOLD_BLOCK_TEXT.grant.notSent;
    // The listener never heard this hold, so the daemon says so once the listener's grace is over.
    await expect(page.getByRole("status").filter({ hasText: detail })).toBeVisible({ timeout: 10_000 });
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    expect(entries.filter(entry => entry.rule === "not-sent").map(entry => [entry.outcome, entry.detail])).toEqual([["failed", detail]]);

    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const history = page.getByRole("region", { name: "Recently heard" });
    const row = history.getByRole("row").filter({ hasText: detail });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("not sent");
    await capture(history, "revoked-hold-recently-heard");
  } finally {
    stop();
  }
});

test("a press the desktop could not hand to the listener says Not listening, and key-up leaves a Not sent row", async ({ daemon, dashboard: page }) => {
  const { status, shortcut, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.grant).toEqual(expect.any(String));
    // The listener's pipe was closed: the desktop says the press never reached it. The directive
    // alone opens nothing, because a direct hold opens on the pipe edge.
    await shortcut.set(true, undefined, true);
    await expect(status).toContainText("Not listening");
    await expect(status).toContainText(VOICE_HOLD_BLOCK_TEXT.listener.now);
    await expect(status).not.toContainText("Listening while held");
    await capture(status, "undelivered-press-not-listening");

    await shortcut.set(false);
    await expect(status).toContainText("Waiting for hotkey");
    const detail = VOICE_HOLD_BLOCK_TEXT.listener.notSent;
    await expect(page.getByRole("status").filter({ hasText: detail })).toBeVisible({ timeout: 10_000 });
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    expect(entries.filter(entry => entry.rule === "not-sent").map(entry => [entry.outcome, entry.detail])).toEqual([["failed", detail]]);

    // The next press reaches the listener and is listening again.
    await shortcut.set(true);
    await expect(status).toContainText("Listening while held");
    await shortcut.set(false);
  } finally {
    stop();
  }
});

test("a hold pressed before the listener's first poll says Not listening, then Listening while held once the poll authorizes it", async ({ daemon, dashboard: page }) => {
  const { status, shortcut, listener, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    // Pause the periodic hello and shortcut report (both stay live well past this test), so that
    // only the poll itself can move the status line.
    listener.stop();
    shortcut.stop();
    // The fixture listener has said hello but has not polled: no directive covers this press yet.
    await shortcut.set(true);
    await expect(status).toContainText("Not listening");
    await expect(status).toContainText(VOICE_HOLD_BLOCK_TEXT.listener.now);

    // Its first poll authorizes the press that is already down; the status line follows without another key event.
    expect((await listenerDirective(daemon)).capture).toBe(true);
    await expect(status).toContainText("Listening while held", { timeout: 3000 });
    await expect(status).toContainText("Release to finish");
    await expect(status).not.toContainText("Not listening");
    await capture(status, "first-poll-listening");
    await shortcut.set(false);
  } finally {
    stop();
  }
});
