import type { Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { test, expect } from "../fixtures/test.ts";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import { beListener, beVoiceShortcut, enableVoice, listenerDirective, sendHello, transcriptSample } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

async function capture(page: Page, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("live-transcript");
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, name + ".png") });
}

test("a direct hold shows and clears live words while shell key reports are missing", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await openVoiceTab(page, "On screen", daemon.baseURL);
  const config = await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } });
  expect(config.ok()).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3" });
  const { state } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
  const shortcut = await beVoiceShortcut(daemon, state);
  try {
    const { localHold } = await listenerDirective(daemon);
    expect(localHold).toBeDefined();
    const press = voiceHostTimeUs();
    const revision = localHold!.grant + ":" + press;
    const words = { phase: "words" as const, onset: press, text: "check the build" };
    expect(await transcriptSample(daemon, words, crypto.randomUUID() + ":" + press)).toBe(false);
    expect(await transcriptSample(daemon, words, revision)).toBe(true);
    const overlay = page.getByRole("complementary", { name: "Live voice transcript" });
    await expect(overlay).toContainText(words.text);
    await capture(page, "direct-hold-before-shell-report");
    expect(await transcriptSample(daemon, { phase: "closed" }, revision)).toBe(true);
    expect(await transcriptSample(daemon, words, revision)).toBe(false);
    await expect(overlay).toHaveCount(0);
  } finally {
    shortcut.stop();
    listener.stop();
  }
});

for (const style of ["capsule", "card"] as const) {
  test(`${style} retains words after a same-onset wordless final`, async ({ dashboard: page, daemon }) => {
    await enableVoice(daemon);
    await openVoiceTab(page, "On screen", daemon.baseURL);
    await page.getByLabel("Transcript style").selectOption(style);
    const overlay = page.getByRole("complementary", { name: "Live voice transcript" });
    const status = page.getByRole("status", { name: "Voice feedback" });
    const listener = await beListener(daemon);
    try {
      const partial = { phase: "words" as const, onset: 1, text: "hello" };
      expect(await transcriptSample(daemon, partial)).toBe(true);
      await expect(overlay.locator("span")).toHaveText("hello");
      expect(await transcriptSample(daemon, { ...partial, text: "...", final: true })).toBe(true);
      // Wait for a subsequent state update to reach the renderer before inspecting the words.
      expect(await transcriptSample(daemon, { phase: "ready" })).toBe(true);
      await expect(status).toHaveText("Microphone ready");
      await expect(overlay).toHaveClass(new RegExp("vt-" + style));
      await expect(overlay.locator("span")).toHaveText("hello");
      await capture(page, style + "-wordless-final");
      await expect(overlay).toHaveCount(0, { timeout: 6500 });
      await expect(page.locator("button.vi-status-line")).toHaveAccessibleName("Voice: listening. Mute");
    } finally { listener.stop(); }
  });

  test(`${style} expires while listening and returns for fresh words`, async ({ dashboard: page, daemon }) => {
    await enableVoice(daemon);
    await openVoiceTab(page, "On screen", daemon.baseURL);
    await page.getByLabel("Transcript style").selectOption(style);
    const overlay = page.getByRole("complementary", { name: "Live voice transcript" });
    const listening = page.locator("button.vi-status-line");
    const listener = await beListener(daemon);
    try {
      await expect(listening).toHaveAccessibleName("Voice: listening. Mute");
      await expect(overlay).toHaveCount(0);
      const partial = { phase: "words" as const, onset: 1, text: "turn on" };
      expect(await transcriptSample(daemon, partial)).toBe(true);
      await expect(overlay).toContainText(partial.text);
      await page.waitForTimeout(2800);
      const extended = { ...partial, text: "turn off" };
      expect(await transcriptSample(daemon, extended)).toBe(true);
      await expect(overlay).toContainText(extended.text);
      await page.waitForTimeout(2800);
      await expect(overlay).toContainText(extended.text); // Past the first words' deadline.
      expect(await transcriptSample(daemon, extended)).toBe(true);
      expect(await transcriptSample(daemon, partial)).toBe(true);
      await expect(overlay).toContainText(partial.text);
      expect(await transcriptSample(daemon, { phase: "ready" })).toBe(true);
      await expect(overlay).toHaveCount(0, { timeout: 3500 });
      await expect(listening).toBeVisible();
      await capture(page, style + "-expired");
      expect(await transcriptSample(daemon, extended)).toBe(true);
      expect(await transcriptSample(daemon, { phase: "audio", onset: 2 })).toBe(true);
      expect(await transcriptSample(daemon, { ...partial, text: "turn on the light", final: true })).toBe(true);
      await expect(page.getByRole("status", { name: "Voice feedback" })).toHaveText("Audio detected");
      await expect(overlay).toHaveCount(0);
      expect(await transcriptSample(daemon, { phase: "audio", onset: 3 })).toBe(true);
      expect(await transcriptSample(daemon, { ...partial, onset: 2, text: "fresh speech", final: true })).toBe(true);
      await expect(overlay.locator("span")).toHaveText("fresh speech");
      await expect(overlay).toHaveClass(new RegExp("vt-" + style));
      await capture(page, style + "-fresh");
    } finally { listener.stop(); }
  });
}

test("live capture shows rolling words in the saved overlay", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await openVoiceTab(page, "On screen", daemon.baseURL);
  const overlay = page.getByRole("complementary", { name: "Live voice transcript" });
  const status = page.getByRole("status", { name: "Voice feedback" });
  const show = page.getByLabel("Show live transcript");
  const style = page.getByLabel("Transcript style");
  const corner = page.getByLabel("Corner card placement");
  const limit = page.getByLabel("Maximum transcript words");
  await expect(show).toBeChecked();
  await expect(style).toHaveValue("capsule");
  await expect(corner).toHaveCount(0);
  await expect(limit).toHaveValue("50");
  await style.hover();
  await expect(page.locator(".tooltip").filter({ hasText: "Choose a wrapping corner card or a bottom-center capsule" })).toBeVisible();
  await page.mouse.move(1, 1);
  await expect(overlay).toHaveCount(0);
  const listener = await beListener(daemon);
  try {
    const onset = 1;
    const statusIndicator = page.locator("button.vi-status-line");
    await expect(statusIndicator).toHaveAccessibleName("Voice: listening. Mute");
    await expect(overlay).toHaveCount(0);
    await expect(status).toBeEmpty();
    expect(await transcriptSample(daemon, { phase: "ready" })).toBe(true);
    await expect(overlay).toHaveCount(0);
    await expect(status).toHaveText("Microphone ready");
    await capture(page, "ready");
    expect(await transcriptSample(daemon, { phase: "audio", onset })).toBe(true);
    await expect(overlay).toHaveCount(0);
    await expect(status).toHaveText("Audio detected");
    await capture(page, "audio");
    const words = Array.from({ length: 55 }, (_, i) => `word${i + 1}`);
    const phrase = (n: number, phraseOnset = onset) => transcriptSample(daemon, { phase: "words", onset: phraseOnset, text: words.slice(0, n).join(" ") });
    expect(await phrase(3)).toBe(true);
    await expect(overlay.locator("span")).toHaveText("word1 word2 word3");
    await expect(status).toHaveText("Transcribing");
    expect(await phrase(words.length)).toBe(true);
    await expect(overlay.locator("span")).toHaveText(words.slice(-50).join(" "));
    await expect(overlay.locator("strong")).toHaveText("Transcribing");
    await expect(status).toHaveText("Transcribing");
    const viewport = page.viewportSize()!;
    await expect.poll(async () => {
      const box = await overlay.boundingBox();
      return box && Math.round(box.x + box.width / 2);
    }).toBe(Math.round(viewport.width / 2));
    await capture(page, "capsule");
    await style.selectOption("card");
    await expect(corner).toHaveValue("bottom-right");
    const right = (await overlay.boundingBox())!;
    expect(right.x + right.width).toBeCloseTo(viewport.width - 16);
    expect((await overlay.locator("span").boundingBox())!.height).toBeGreaterThan(32);
    await capture(page, "right");
    await corner.selectOption("bottom-left");
    await expect.poll(async () => (await overlay.boundingBox())?.x).toBe(16);
    await capture(page, "left");
    await limit.fill("7");
    await limit.press("Enter");
    await expect(overlay.locator("span")).toHaveText(words.slice(-7).join(" "));
    await style.selectOption("capsule");
    await expect.poll(async () => {
      const box = await overlay.boundingBox();
      return box && Math.round(box.x + box.width / 2);
    }).toBe(Math.round(viewport.width / 2));
    await show.uncheck();
    await expect(overlay).toHaveCount(0);
    await page.reload();
    await openVoiceTab(page, "On screen");
    await expect(show).not.toBeChecked();
    await expect(style).toHaveValue("capsule");
    await expect(limit).toHaveValue("7");
    await style.selectOption("card");
    await expect(corner).toHaveValue("bottom-left");
    await show.check();
    await expect.poll(() => phrase(3, onset + 1)).toBe(true);
    await expect(overlay).toBeVisible();
    await statusIndicator.click();
    await expect(overlay).toHaveCount(0);
    expect(await phrase(3)).toBe(false);
    await capture(page, "muted");
    await expect(statusIndicator).toHaveAccessibleName("Voice: muted. Unmute");
    await statusIndicator.click();
    await expect.poll(() => phrase(4)).toBe(true);
    await expect(overlay.locator("span")).toHaveText("word1 word2 word3 word4");
    listener.stop();
    await sendHello(daemon, { microphone: "denied" });
    await expect(statusIndicator).toHaveAccessibleName("Voice: not listening. Open Setup");
    await expect(overlay).toHaveCount(0);
    await expect(status).toBeEmpty();
    const disabled = await page.request.put(daemon.baseURL + "/api/feature-flags", {
      data: { kind: "flag", id: "voice", enabled: false },
    });
    expect(disabled.ok()).toBe(true);
    await expect(show).toHaveCount(0);
    await expect(overlay).toHaveCount(0);
    expect((await page.request.post(daemon.baseURL + "/voice/listener/transcript", {
      data: { phase: "ready" },
    })).status()).toBe(404);
  } finally { listener.stop(); }
});

test("all 100 long words remain readable in a short window with the status in view", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await openVoiceTab(page, "On screen", daemon.baseURL);
  const limit = page.getByLabel("Maximum transcript words");
  await limit.fill("100");
  await limit.press("Enter");
  const listener = await beListener(daemon);
  try {
    await page.setViewportSize({ width: 800, height: 360 });
    const words = Array.from({ length: 100 }, (_, i) => "acknowledgement" + (i + 1)).join(" ");
    expect(await transcriptSample(daemon, { phase: "words", onset: 1, text: words })).toBe(true);
    const overlay = page.getByRole("complementary", { name: "Live voice transcript" });
    const body = overlay.locator("span");
    await expect(body).toHaveText(words);
    const box = (await overlay.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(16);
    expect(box.y + box.height).toBeLessThanOrEqual(360);
    await expect(overlay.locator("strong")).toBeInViewport({ ratio: 1 });
    expect(await body.evaluate(el => el.scrollHeight)).toBeGreaterThan((await body.boundingBox())!.height);
    await body.click();
    await page.keyboard.press("End");
    await expect.poll(() => body.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
    await expect(overlay.locator("strong")).toBeInViewport({ ratio: 1 });
    await capture(page, "short-window");
  } finally { listener.stop(); }
});

test("live transcript controls use the same typography as the other settings rows", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await openVoiceTab(page, "Listening", daemon.baseURL);
  const group = page.getByRole("group", { name: "Live transcript" });
  const font = (el: Element) => {
    const css = getComputedStyle(el);
    return { family: css.fontFamily, size: css.fontSize, weight: css.fontWeight };
  };
  // The reference row is on Listening; the transcript rows are on On screen.
  const reference = await page.getByText("Listening mode", { exact: true }).evaluate(font);
  const selectFont = await page.getByLabel("Listening mode", { exact: true }).evaluate(font);
  await openVoiceTab(page, "On screen");
  await group.getByLabel("Transcript style").selectOption("card");
  for (const name of ["Show live transcript", "Transcript style", "Maximum transcript words", "Corner card placement"]) {
    expect(await group.getByText(name, { exact: true }).first().evaluate(font), name).toEqual(reference);
  }
  expect(await group.getByLabel("Transcript style").evaluate(font)).toEqual(selectFont);
  expect(await group.getByLabel("Corner card placement").evaluate(font)).toEqual(selectFont);
  const numberFont = await group.getByLabel("Maximum transcript words").evaluate(font);
  await capture(page, "settings-typography");
  await page.goto(daemon.baseURL + "/#/settings/worktrees");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  expect(numberFont).toEqual(await page.getByRole("spinbutton", { name: "Keep its worktree for" }).evaluate(font));
});
