import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";
import { runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { heardCellName, openVoiceTab } from "../fixtures/voice-settings.ts";
import { beListener, enableVoice, startSpeech, transcriptSample } from "../fixtures/voice.ts";

// The wake word (docs/voice.md, "Wake word"): with it required, Always-on listening does nothing
// until "Houston" is heard in the first three words of a phrase.

async function evidence(target: Page | Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-wake-word");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, name + ".png"), animations: "disabled" });
}

const voiceConfig = async (page: Page, daemon: DaemonHandle) =>
  (await (await page.request.get(daemon.baseURL + "/api/voice/config")).json()).config;
const heard = async (page: Page, daemon: DaemonHandle): Promise<{ text: string; rule: string }[]> =>
  (await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json()).entries;
const toTheAgent = (page: Page, name: string) => page.getByRole("status").filter({ hasText: "To " + name });
const transcript = (page: Page) => page.getByRole("complementary", { name: "Live voice transcript" });

async function requireWakeWord(page: Page, daemon: DaemonHandle) {
  await setupCards(page, daemon);
  await setFeatureFlag(daemon.baseURL, "voice-wake-word", true);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { wakeWordRequired: true } })).ok()).toBe(true);
}

/** One phrase as a listener reports it: live words to the transcript and the text field, then the final. */
async function speak(daemon: DaemonHandle, text: string) {
  const speech = await startSpeech(daemon);
  const words = text.split(" ");
  await transcriptSample(daemon, { phase: "audio", onset: speech.onset });
  for (let count = 1; count <= words.length; count++) {
    const live = words.slice(0, count).join(" ");
    expect(await transcriptSample(daemon, { phase: "words", onset: speech.onset, text: live })).toBe(true);
    await (await speech.preview(live)).body?.cancel();
  }
  expect((await (await speech.finish(text)).json()).accepted).toBe(true);
}

/** Every live transcript, voice card and field edit the page draws from here on, however briefly. */
async function recordScreen(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as Window & { voiceSeen?: string[] }).voiceSeen = seen;
    const read = () => {
      for (const node of document.querySelectorAll<HTMLElement>('aside[aria-label="Live voice transcript"], [role="status"]')) {
        if (node.textContent?.trim()) seen.push(node.textContent.trim());
      }
    };
    new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true });
    window.addEventListener("voice-dictation", event => seen.push("typed: " + (event as CustomEvent<{ text: string }>).detail.text));
  });
  return () => page.evaluate(() => (window as Window & { voiceSeen?: string[] }).voiceSeen!);
}

test("the wake word settings appear with the preview flag, start off, persist and refuse a word that cannot work", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await openVoiceTab(page, "Listening", daemon.baseURL);
  const group = page.getByRole("group", { name: "Wake word" });
  await expect(page.getByRole("textbox", { name: "Separator word" })).toBeVisible();
  await expect(group).toHaveCount(0);

  await setFeatureFlag(daemon.baseURL, "voice-wake-word", true);
  await expect(group).toBeVisible();
  const required = group.getByRole("checkbox", { name: "Require a wake word" });
  const field = group.getByRole("textbox", { name: "Wake word" });
  await expect(required).toBeEnabled();
  await expect(required).not.toBeChecked();
  await expect(field).toHaveValue("Houston");
  await expect(group).toContainText(/“Houston, \w+, check the build\.”/u);
  await required.press("Space");
  await expect(required).toBeChecked();
  await expect.poll(async () => (await voiceConfig(page, daemon)).wakeWordRequired).toBe(true);
  await required.blur();
  await page.mouse.move(0, 0);
  for (const [skin, scheme] of [[null, "dark"], ["daylight", "light"]] as const) {
    if (!process.env.MC_E2E_EVIDENCE) break;
    await page.evaluate(([skin, scheme]) => {
      if (skin) document.documentElement.dataset.skin = skin;
      else delete document.documentElement.dataset.skin;
      document.documentElement.style.colorScheme = scheme;
    }, [skin, scheme] as const);
    await evidence(group, "settings-" + scheme);
    await evidence(page, "settings-page-" + scheme);
  }

  await field.fill("Jupiter");
  await field.press("Enter");
  await expect.poll(async () => (await voiceConfig(page, daemon)).wakeWord).toBe("Jupiter");
  await page.reload();
  await expect(field).toHaveValue("Jupiter");
  await expect(required).toBeChecked();
  await expect(group.getByRole("note")).toHaveCount(0);

  for (const [word, refusal] of [
    ["cancel", "“cancel” is already a voice command. Choose another word."],
    ["Baygel", "“Baygel” sounds the same as the separator word “bagel”. Choose another word."],
    ["Nova", "“Nova” sounds the same as the agent name “Nova”. Choose another word."],
  ] as const) {
    await field.fill(word);
    await field.press("Enter");
    await expect(group.getByRole("alert")).toHaveText(refusal);
    await expect(field).toHaveValue("Jupiter");
    await expect(field).toHaveAttribute("aria-invalid", "true");
  }
  await evidence(group, "settings-refused");
  expect((await voiceConfig(page, daemon)).wakeWord).toBe("Jupiter");

  // An everyday word is allowed, with a caution. An empty field restores the default.
  await field.fill("table");
  await field.press("Enter");
  await expect(group.getByRole("note")).toContainText("“table” is an everyday word, so ordinary talk can wake voice.");
  await evidence(group, "settings-everyday-word");
  await field.fill("");
  await field.press("Enter");
  await expect.poll(async () => (await voiceConfig(page, daemon)).wakeWord).toBe("Houston");
  await expect(group.getByRole("alert")).toHaveCount(0);

  // The separator word may not sound like it either.
  const separator = page.getByRole("textbox", { name: "Separator word" });
  await separator.fill("Hewston");
  await separator.press("Enter");
  await expect(page.locator('[data-anchor="voice/separator"]').getByRole("alert")).toContainText("the wake word “Houston”");
  await expect(separator).toHaveValue("bagel");

  await page.getByRole("combobox", { name: "Listening mode" }).selectOption("push-to-talk");
  await expect(required).toBeDisabled();
  await expect(field).toBeDisabled();
  await expect(group).toContainText("In Push-to-talk the key replaces the wake word.");
});

test("settings search finds the wake word, and Custom words is one click away", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await setFeatureFlag(daemon.baseURL, "voice-wake-word", true);
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("require a wake word");
  await page.getByRole("option", { name: /Require a wake word, setting/ }).click();
  const group = page.getByRole("group", { name: "Wake word" });
  await expect(group).toBeInViewport();
  await group.getByRole("button", { name: "Custom words" }).click();
  await expect(page.getByRole("tab", { name: "Custom words", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("without the wake word nothing appears, is typed or is kept, and with it the message goes to Steve", async ({ dashboard: page, daemon }) => {
  await requireWakeWord(page, daemon);
  const listener = await beListener(daemon);
  try {
    await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Carol");
    const screen = await recordScreen(page);
    const phrases = ["Steve, check the build", "we should paint the kitchen", "send that to Steve", "History, Steve, check the build",
      "Steve, check the build, bagel, Carol, report status", "and so we drove all day Houston, Steve, check the build"];
    for (const phrase of phrases) await speak(daemon, phrase);
    await page.getByRole("button", { name: "Dispatch", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const task = dialog.getByPlaceholder("What should this agent do?");
    await expect(task).toBeFocused();
    for (const phrase of phrases) await speak(daemon, phrase);
    await expect(task).toHaveValue("");
    expect(await heard(page, daemon)).toEqual([]);

    // With the word in front, the field takes the rest, the agent's name included.
    await speak(daemon, "Houston, Steve, check the logs");
    await expect(task).toHaveValue("Steve, check the logs");
    const shown = await screen();
    expect(shown.filter(text => /build|kitchen|status|Houston|resend/iu.test(text)), "nothing was drawn for the silent phrases").toEqual([]);
    expect(shown.some(text => text.includes("check the logs")), "the recorder sees what is drawn").toBe(true);
    await evidence(dialog, "dictation-after-the-word");
    await task.fill("");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await speak(daemon, "Houston, Steve, check the build");
    await expect(toTheAgent(page, "Steve")).toContainText("check the build");
    await expect(transcript(page)).toContainText("Steve, check the build");
    await expect(transcript(page)).not.toContainText("Houston");
    await evidence(page, "message-to-steve");
    // Something is counting down now: "cancel" needs no wake word, and another message still does.
    await speak(daemon, "Carol, report status");
    await expect(toTheAgent(page, "Carol")).toHaveCount(0);
    await speak(daemon, "cancel");
    await expect(toTheAgent(page, "Steve").getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);

    // One wake word covers both messages.
    await speak(daemon, "Houston, Steve, check the tests, bagel, Carol, report status");
    await expect(toTheAgent(page, "Steve").filter({ hasText: "check the tests" })).toBeVisible();
    await expect(toTheAgent(page, "Carol").filter({ hasText: "report status" })).toBeVisible();
  } finally {
    listener.stop();
  }
});

test("a name answers \"Who is this for?\" and Inbox opens without the wake word", async ({ dashboard: page, daemon }) => {
  await requireWakeWord(page, daemon);
  const listener = await beListener(daemon);
  try {
    await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Carol");
    await speak(daemon, "Houston, paint the kitchen");
    const question = page.getByRole("status").filter({ hasText: "paint the kitchen" }).filter({ has: page.getByRole("button", { name: /Carol/ }) });
    await expect(question).toBeVisible();
    await evidence(question, "who-is-this-for");
    await speak(daemon, "Steve, check the build");
    await expect(toTheAgent(page, "Steve")).toHaveCount(0);
    await expect(question).toBeVisible();
    await speak(daemon, "Carol");
    await expect(toTheAgent(page, "Carol")).toContainText("paint the kitchen");
    await speak(daemon, "Inbox");
    await expect.poll(async () => (await heard(page, daemon))[0]?.rule).toBe("open-inbox");
  } finally {
    listener.stop();
  }
});

test("a voice form opens without the wake word and takes everything until it closes", async ({ dashboard: page, daemon }) => {
  await requireWakeWord(page, daemon);
  await setFeatureFlag(daemon.baseURL, "voice-form-fill", true);
  const listener = await beListener(daemon);
  try {
    await runningAgent(page, daemon, "Steve");
    await speak(daemon, "Dispatch fix the slow login");
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expect(dialog).toBeVisible();
    await expectContentClearsBorder(dialog);
    await expect(dialog.getByRole("status", { name: "Voice form fill" })).toBeVisible();
    await dialog.getByRole("button", { name: /^(Backlog|Task) details/ }).focus();
    await speak(daemon, "Steve, check the build");
    await expect(dialog).toBeVisible();
    await expect(toTheAgent(page, "Steve")).toHaveCount(0);
    expect(await heard(page, daemon)).toEqual([]);
  } finally {
    listener.stop();
  }
});

test("a near miss of the wake word is listed in Recently heard, and the words after it can be sent on", async ({ dashboard: page, daemon }) => {
  await requireWakeWord(page, daemon);
  const listener = await beListener(daemon);
  try {
    await runningAgent(page, daemon, "Steve");
    await speak(daemon, "Mouston, check the release notes");
    await expect(transcript(page)).toHaveCount(0);
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const row = page.getByRole("region", { name: "Recently heard" }).getByRole("row")
      .filter({ has: page.getByRole("cell", { name: heardCellName("Mouston, check the release notes") }) });
    await expect(row).toContainText("near miss of the wake word");
    await evidence(page.getByRole("region", { name: "Recently heard" }), "near-miss");
    await speak(daemon, "Houston, send that to Steve");
    const card = page.getByRole("status").filter({ hasText: "Resend to Steve" });
    await expect(card).toContainText("check the release notes");
    await expect(card).not.toContainText("Mouston");
  } finally {
    listener.stop();
  }
});

test("while a message counts down, a short breath after the wake word does not lose the message", async ({ dashboard: page, daemon }) => {
  await requireWakeWord(page, daemon);
  const listener = await beListener(daemon);
  try {
    await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Carol");
    await speak(daemon, "Houston, Carol, run the tests");
    await expect(toTheAgent(page, "Carol")).toContainText("run the tests");
    const screen = await recordScreen(page);

    // The listener ended this phrase at the breath, before the message was said.
    const indicator = page.locator("button.vi-status-line");
    await expect(indicator).toContainText('Waiting for "Houston"');
    await speak(daemon, "Houston");
    await page.waitForTimeout(700);
    await expect(indicator, "what follows the breath needs no word").toHaveAccessibleName("Voice: listening. Mute");
    const speech = await startSpeech(daemon);
    await transcriptSample(daemon, { phase: "audio", onset: speech.onset });
    await transcriptSample(daemon, { phase: "words", onset: speech.onset, text: "Steve, check the" });
    await expect(transcript(page), "the words after the breath show while they are spoken").toContainText("Steve, check the");
    await evidence(page, "breath-live-words");
    expect((await (await speech.finish("Steve, check the build")).json()).accepted).toBe(true);
    await expect(toTheAgent(page, "Steve")).toContainText("check the build");
    await expect(toTheAgent(page, "Carol")).toContainText("run the tests");
    await evidence(page, "breath-one-message");
    expect((await heard(page, daemon)).map(entry => entry.text)).toEqual(["Steve, check the build", "Carol, run the tests"]);

    // With nothing after the breath, the name alone is answered once the End-of-speech delay is over.
    await speak(daemon, "Houston, Steve");
    const notice = page.getByRole("status").filter({ hasText: "Not sent. Say a message after the name." });
    await expect(notice).toHaveCount(0);
    await expect(notice).toBeVisible();
    await evidence(notice, "breath-nothing-followed");
    // The word alone does nothing, and what comes after the delay needs it again.
    await speak(daemon, "Houston");
    await page.waitForTimeout(2600);
    await expect(indicator).toContainText('Waiting for "Houston"');
    await speak(daemon, "Steve, deploy the site");
    await expect(toTheAgent(page, "Steve").filter({ hasText: "deploy" })).toHaveCount(0);
    expect((await screen()).filter(text => /Houston|deploy/iu.test(text))).toEqual([]);
  } finally {
    listener.stop();
  }
});

test("a name said into a text field during a countdown stays there, whether or not the rest follows", async ({ dashboard: page, daemon }) => {
  await requireWakeWord(page, daemon);
  const listener = await beListener(daemon);
  try {
    await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Carol");
    await speak(daemon, "Houston, Carol, run the tests");
    await expect(toTheAgent(page, "Carol")).toContainText("run the tests");
    await page.getByRole("button", { name: "Dispatch", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    const task = dialog.getByPlaceholder("What should this agent do?");
    await expect(task).toBeFocused();
    const notice = page.getByRole("status").filter({ hasText: "Not sent." });

    // The caret stays, and nothing follows.
    await speak(daemon, "Houston, Steve,");
    await page.waitForTimeout(2600);
    await expect(task).toHaveValue("Steve,");

    // The rest follows a breath, and takes the place of what was there.
    await task.fill("");
    await speak(daemon, "Houston, Steve,");
    await page.waitForTimeout(700);
    await speak(daemon, "check the build");
    await expect(task).toHaveValue("Steve, check the build");

    // The caret leaves before the wait is over.
    await task.fill("");
    await speak(daemon, "Houston, Steve,");
    await task.blur();
    await page.waitForTimeout(2600);
    await expect(task).toHaveValue("Steve,");
    await expect(notice).toHaveCount(0);
    expect((await heard(page, daemon)).map(entry => entry.text)).toEqual(["Carol, run the tests"]);
    await evidence(dialog, "name-kept-in-field");
  } finally {
    listener.stop();
  }
});

test("a message whose caret moves during the breath is typed whole in one field", async ({ dashboard: page, daemon }) => {
  await requireWakeWord(page, daemon);
  const listener = await beListener(daemon);
  try {
    await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Carol");
    await speak(daemon, "Houston, Carol, run the tests");
    await expect(toTheAgent(page, "Carol")).toContainText("run the tests");
    await page.getByRole("button", { name: "Dispatch", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    const task = dialog.getByPlaceholder("What should this agent do?");
    await dialog.getByRole("button", { name: /^Backlog details/ }).click();
    const title = dialog.getByPlaceholder("summarized from the task if left blank");
    await expect(title).toBeVisible();

    // To another field: the name goes with it.
    await task.focus();
    await speak(daemon, "Houston, Steve,");
    await expect(task).toHaveValue("Steve,");
    await title.focus();
    await page.waitForTimeout(500);
    await speak(daemon, "check the build");
    await expect(title).toHaveValue("Steve, check the build");
    await expect(task).toHaveValue("");

    // Away and back: the rest still takes the name's place.
    await task.focus();
    await speak(daemon, "Houston, Steve,");
    await expect(task).toHaveValue("Steve,");
    await task.blur();
    await task.focus();
    await page.waitForTimeout(500);
    await speak(daemon, "check the logs");
    await expect(task).toHaveValue("Steve, check the logs");
    await expect(title).toHaveValue("Steve, check the build");
    await evidence(dialog, "message-moved-field");
  } finally {
    listener.stop();
  }
});
