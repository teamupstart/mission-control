import type { Page } from "@playwright/test";
import type { HeardEntry } from "../../src/shared/voice-routing.ts";
import { FILLER_ONLY_HOLDS, REPORTED_SIDEKICK_MESSAGES, REPORTED_SIDEKICK_NAME_ONLY, reportedText } from "../../test/fixtures/voice-prefix-corpus.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { expect, test } from "../fixtures/test.ts";
import { beListener, beVoiceShortcut, enableVoice, listenerDirective, say, submitDirectHold } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

test("Push-to-talk arms the desktop listener by default and honors an explicit opt-out", async ({ daemon, dashboard: page }) => {
  await enableVoice(daemon);
  const config = await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } });
  expect(config.ok()).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3" });
  const state = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
  const shortcut = await beVoiceShortcut(daemon, state.state);
  try {
    const session = state.state.pushToTalkSession;
    expect(session).toEqual(expect.any(String));
    await page.goto(daemon.baseURL + "/#/settings/feature-flags");
    await page.getByRole("textbox", { name: "Filter feature flags" }).fill("Direct push-to-talk");
    const toggle = page.getByRole("button", { name: /^Direct push-to-talk:/ });

    await expect(toggle).toHaveAccessibleName("Direct push-to-talk: on");
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.session).toBe(session);
    await captureCard(page, "direct-push-to-talk");
    await toggle.click();
    await expect(toggle).toHaveAccessibleName("Direct push-to-talk: off");
    await expect.poll(async () => (await listenerDirective(daemon)).localHold).toBeUndefined();
    await toggle.click();
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.session).toBe(session);
  } finally {
    shortcut.stop();
    listener.stop();
  }
});

test("a missing direct hold acknowledgement explains the failed delivery and preserves the words", async ({ daemon, dashboard: page }) => {
  await setupCards(page, daemon, 2);
  await runningAgent(page, daemon, "Steve");
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: {
    listeningMode: "push-to-talk", captureSeconds: 300,
  } })).ok()).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3", reconcilesDirectOnsets: true });
  const { state } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
  const shortcut = await beVoiceShortcut(daemon, state);
  try {
    const { localHold } = await listenerDirective(daemon);
    expect(localHold).toBeDefined();
    await submitDirectHold(daemon, localHold!.grant, "Steve, check the build");
    const card = page.getByRole("status").filter({ hasText: "Failed to send to Steve" });
    await expect(card).toContainText("Find your words in Recently heard", { timeout: 12_000 });
    await captureCard(card, "direct-hold-missing-confirmation");
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json();
    expect(entries).toContainEqual(expect.objectContaining({ text: "Steve, check the build", outcome: "failed" }));
    expect(withDaemonDb(daemon, db => db.prepare("SELECT count(*) AS n FROM session_spoken_turns").get()?.n)).toBe(0);
  } finally {
    shortcut.stop();
    listener.stop();
  }
});

/** Push-to-talk with the address window on, a fixture listener and its shortcut armed for direct holds. */
async function holdToTalk(page: Page, daemon: DaemonHandle) {
  await setupCards(page, daemon);
  expect((await page.request.put(daemon.baseURL + "/api/feature-flags", { data: {
    kind: "flag", id: "voice-prefix-recovery", enabled: true,
  } })).ok()).toBe(true);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } })).ok()).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3" });
  const { state } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
  const shortcut = await beVoiceShortcut(daemon, state);
  const hold = async (text: string) => {
    const { localHold } = await listenerDirective(daemon);
    expect(localHold).toBeDefined();
    await submitDirectHold(daemon, localHold!.grant, text);
  };
  return { hold, stop: () => { shortcut.stop(); listener.stop(); } };
}

test("a push-to-talk hold with no call sign asks who it is for, or shows a not-sent notice, and never drops the words", async ({ daemon, dashboard: page }) => {
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    const text = "Check how the title fits in the conversation window and on the cards.";
    await hold(text);
    const notice = page.getByRole("status").filter({ hasText: "Not sent. No recipients are running." });
    await expect(notice).toContainText(text);
    await captureCard(notice, "unaddressed-hold-not-sent");

    await runningAgent(page, daemon, "Steve");
    await hold(text);
    const picker = page.getByRole("status").filter({ hasText: "Who is this for?" });
    await expect(picker).toContainText(text);
    await expect(picker).toContainText("Say a recipient’s name or click a row.");
    await page.mouse.move(0, 0);
    await captureCard(picker, "unaddressed-hold-picker");
    // Nothing is queued for any session until a recipient is picked.
    expect(withDaemonDb(daemon, db => db.prepare("SELECT count(*) AS n FROM session_spoken_turns").get()?.n)).toBe(0);
    await picker.getByRole("button", { name: /Steve/ }).click();
    const confirmation = page.getByRole("status").filter({ hasText: "To Steve" });
    await expect(confirmation).toContainText(text);
    await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();

    await hold(REPORTED_SIDEKICK_NAME_ONLY.text);
    await expect(page.getByRole("status").filter({ hasText: "Not sent. Say a message after the name." })).toContainText(REPORTED_SIDEKICK_NAME_ONLY.text);

    for (let i = 0; i < 5; i++) await hold(text + " " + i);
    await hold(text);
    const full = page.getByRole("status").filter({ hasText: "Not sent. The voice cards are full." });
    await expect(full).toContainText(text);
    await captureCard(full, "unaddressed-hold-at-capacity");

    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    expect(entries.filter(entry => entry.text === text).map(entry => [entry.rule, entry.outcome, entry.detail]))
      .toEqual([["unaddressed-hold", "cancelled", "Not sent. The voice cards are full."], ["unaddressed-hold", "cancelled", "picked"],
        ["unaddressed-hold", "cancelled", "Not sent. No recipients are running."]]);
  } finally {
    stop();
  }
});

test("a push-to-talk hold of only one or two fillers is ignored like Always-on, and a hold with a real word still asks", async ({ daemon, dashboard: page }) => {
  await runningAgent(page, daemon, "Steve");
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    for (const text of FILLER_ONLY_HOLDS) await hold(text);
    // A later hold with a real word still asks, so the fillers above were routed, not lost in flight.
    const words = "Check the build.";
    await hold(words);
    const picker = page.getByRole("status").filter({ hasText: "Who is this for?" });
    await expect(picker).toContainText(words);
    await expect(picker).toHaveCount(1);
    await expect(page.getByRole("status").filter({ hasText: "Not sent." })).toHaveCount(0);
    expect(withDaemonDb(daemon, db => db.prepare("SELECT count(*) AS n FROM session_spoken_turns").get()?.n)).toBe(0);
    await picker.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(picker).toHaveCount(0);

    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    expect(FILLER_ONLY_HOLDS.map(text => entries.filter(entry => entry.text === text).map(entry => [entry.rule, entry.outcome])))
      .toEqual(FILLER_ONLY_HOLDS.map(() => [["no-name", "ignored"]]));
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const history = page.getByRole("region", { name: "Recently heard" });
    for (const text of FILLER_ONLY_HOLDS) {
      const row = history.getByRole("row").filter({ has: page.getByText(text, { exact: true }) });
      await expect(row).toHaveCount(1);
      await expect(row).toContainText("no opening name");
      await expect(row).toContainText("Not routed");
    }
    await captureCard(history, "filler-only-holds-ignored");
  } finally {
    stop();
  }
});

/** Ordinary speech with a word that only sounds like Steve, and no punctuation after it. */
const SOUND_ALIKE_MENTION = "Uh Stevie check the build";

test("the same unaddressed words in Always-on are ignored without a card, as is a word that only sounds like a call sign", async ({ daemon, dashboard: page }) => {
  await setupCards(page, daemon);
  expect((await page.request.put(daemon.baseURL + "/api/feature-flags", { data: {
    kind: "flag", id: "voice-prefix-recovery", enabled: true,
  } })).ok()).toBe(true);
  await runningAgent(page, daemon, "Steve");
  const text = "Check how the title fits in the conversation window and on the cards.";
  for (const words of [text, SOUND_ALIKE_MENTION, "I think Stevie broke it again."]) await say(daemon, words);
  await expect.poll(async () => ((await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json()).entries as HeardEntry[])
    .filter(entry => [text, SOUND_ALIKE_MENTION, "I think Stevie broke it again."].includes(entry.text)).map(entry => [entry.rule, entry.outcome]))
    .toEqual([["no-name", "ignored"], ["no-name", "ignored"], ["no-name", "ignored"]]);
  await expect(page.getByRole("status").filter({ hasText: "Who is this for?" })).toHaveCount(0);
  // With punctuation after it, the sound-alike asks in Always-on too.
  await say(daemon, "Uh, Stevie, check the build.");
  const unsure = page.getByRole("status").filter({ hasText: "Who is this for?" });
  await expect(unsure.locator("u")).toHaveText("Stevie,");
  await expect(unsure.getByRole("button", { name: /Steve/ })).toBeVisible();
});

test("in a push-to-talk hold a word that only sounds like a call sign asks for that call sign", async ({ daemon, dashboard: page }) => {
  await runningAgent(page, daemon, "Luna");
  await runningAgent(page, daemon, "Steve");
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    await hold(SOUND_ALIKE_MENTION);
    const unsure = page.getByRole("status").filter({ hasText: "Who is this for?" });
    await expect(unsure).toContainText("Not sent: something came before the name.");
    await expect(unsure.locator("u")).toHaveText("Stevie");
    await expect(unsure.getByRole("button", { name: /Steve/ })).toBeVisible();
    await expect(unsure.getByRole("button", { name: /Luna/ })).toHaveCount(0);
    await page.mouse.move(0, 0);
    await captureCard(unsure, "hold-sound-alike-ask");
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    expect(entries.filter(entry => entry.text === SOUND_ALIKE_MENTION).map(entry => [entry.rule, entry.suggested, entry.prefix]))
      .toEqual([["suggested-prefix", ["Steve"], "Uh "]]);
    expect(withDaemonDb(daemon, db => db.prepare("SELECT count(*) AS n FROM session_spoken_turns").get()?.n)).toBe(0);
  } finally {
    stop();
  }
});

test("each reported Sidekick message recovers its address after a push-to-talk release", async ({ daemon, dashboard: page }) => {
  await runningAgent(page, daemon, "Sidekick");
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    const observed = [];
    for (const reported of REPORTED_SIDEKICK_MESSAGES) {
      const text = reportedText(reported);
      await hold(text);
      const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
      const entry = entries.find(row => row.text === text);
      observed.push({ text, rule: entry?.rule, outcome: entry?.outcome, recipient: entry?.matchedName, prefix: entry?.prefix });
    }
    expect(observed).toEqual(REPORTED_SIDEKICK_MESSAGES.map(reported => ({
      text: reportedText(reported), rule: "recovered-prefix", outcome: "pending", recipient: "Sidekick", prefix: reported.prefix,
    })));
    for (const reported of REPORTED_SIDEKICK_MESSAGES) {
      const card = page.getByRole("status").filter({ hasText: reported.message.slice(0, 60) });
      await expect(card).toContainText("Sidekick");
      await expect(card.getByRole("button", { name: "Send now", exact: true })).toBeVisible();
    }
  } finally {
    stop();
  }
});
