import { join } from "node:path";
import type { HeardEntry } from "../../src/shared/voice-routing.ts";
import { expect, test } from "../fixtures/test.ts";
import { captureCard, postCachePlan, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { beListener, sayAccepted, startSpeech } from "../fixtures/voice.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { nativeListener } from "../fixtures/voice-native-listener.ts";
import { concat, gauss, reseed, silence, speech, writeWav } from "../fixtures/voice-preview-fixtures.ts";

test("native audio of Inbox after brief white noise opens the dashboard Inbox", async ({ dashboard: page, daemon }) => {
  const models = process.env.MISSION_LONG_VOICE_MODELS;
  test.skip(process.platform !== "darwin" || !models, "Requires installed macOS FluidAudio models");
  await setupCards(page, daemon);
  const listening = await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "always-on" } });
  expect(listening.ok()).toBe(true);
  const luna = await runningAgent(page, daemon, "Luna");
  await postCachePlan(daemon, luna);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: "Luna" }).first().click();
  await expect(page.locator(".detail-title")).toContainText("Luna on builds");

  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toBeHidden();
  const wav = join(daemon.home, "inbox-after-white-noise.wav");
  reseed(7);
  const whiteNoise = silence(0.18).map(() => gauss() * 0.025);
  writeWav(wav, concat(whiteNoise, speech(daemon.home, "Samantha", "Inbox.")));
  await nativeListener(daemon, models!, wav);

  const { entries }: { entries: HeardEntry[] } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json();
  console.log("FluidAudio on a recording of synthesized Inbox preceded by 180 ms of white noise:",
    JSON.stringify(entries.map(({ text, rule, outcome }) => ({ text, rule, outcome }))));
  expect(entries).toEqual([expect.objectContaining({
    text: expect.stringMatching(/inbox/i), rule: "open-inbox", outcome: "control", detail: "Open Inbox",
  })]);
  await expect(inbox).toBeVisible();
  await expect(inbox.getByRole("option").filter({ hasText: "Cache layer plan" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".voice-card")).toHaveCount(0);
  await expectContentClearsBorder(inbox);
  await captureCard(inbox, "spoken-inbox-native-recording");
});

test("saying Inbox after stray noise selects the current conversation's item and preserves a different selection on repeat", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const flag = await page.request.put(`${daemon.baseURL}/api/feature-flags`, { data: {
    kind: "flag", id: "inbox-title-bar", enabled: true,
  } });
  expect(flag.ok()).toBe(true);
  const steve = await runningAgent(page, daemon, "Steve");
  // File Steve's plan before launching Luna, so his pending item is the untargeted default.
  await postCachePlan(daemon, steve);
  const luna = await runningAgent(page, daemon, "Luna");
  await postCachePlan(daemon, luna);
  const listener = await beListener(daemon);
  try {
    await page.addInitScript(() => {
      Object.assign(window, { missionDesktop: {
        ...window.missionDesktop,
        onOpenSettings: () => () => {},
        revealVoiceDashboard: () => { document.documentElement.dataset.voiceDashboardRevealed = "true"; },
      } });
    });
    const focused = page.waitForResponse(response => response.ok() && response.url().endsWith("/api/voice/open-cards") &&
      response.request().postDataJSON().focused === true);
    await page.reload();
    await focused;
    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    const items = inbox.getByRole("option");
    const steveItem = items.filter({ hasText: "Steve on builds" });
    const lunaItem = items.filter({ hasText: "Luna on builds" });
    await page.getByRole("button", { name: /^Inbox, 2 to answer/ }).click();
    await expect(items).toHaveCount(2);
    await expect(steveItem).toHaveAttribute("aria-selected", "true");
    await expect(lunaItem).toHaveAttribute("aria-selected", "false");
    await page.keyboard.press("Escape");
    await expect(inbox).toBeHidden();
    const dashboard = page.locator("html");
    await expect(dashboard).not.toHaveAttribute("data-voice-dashboard-revealed", "true");

    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: "Luna" }).first().click();
    await expect(page.locator(".detail-title")).toContainText("Luna on builds");
    await sayAccepted(daemon, "Zzzt. Inbox.");
    await expect(inbox).toBeVisible();
    await expect(dashboard).toHaveAttribute("data-voice-dashboard-revealed", "true");
    await expect(lunaItem).toHaveAttribute("aria-selected", "true");
    await expect(steveItem).toHaveAttribute("aria-selected", "false");
    await expectContentClearsBorder(inbox);
    await captureCard(inbox, "spoken-inbox-current-conversation");

    await steveItem.click();
    await expect(steveItem).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".detail-title")).toContainText("Luna on builds");
    await page.evaluate(() => {
      window.addEventListener("voice-open-inbox", () => {
        requestAnimationFrame(() => requestAnimationFrame(() => { document.body.dataset.inboxCommandReceived = "true"; }));
      }, { once: true });
    });
    await sayAccepted(daemon, "Um, inbox!");
    await expect(page.locator("body")).toHaveAttribute("data-inbox-command-received", "true");
    await expect(inbox).toBeVisible();
    await expect(steveItem).toHaveAttribute("aria-selected", "true");
    await expect(lunaItem).toHaveAttribute("aria-selected", "false");
    await expect(page.locator(".voice-card")).toHaveCount(0);
  } finally {
    listener.stop();
  }
});

test("an Inbox command retracts its existing preview and restores the conversation draft", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const listener = await beListener(daemon);
  try {
    await runningAgent(page, daemon, "Steve");
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: "Steve" }).first().click();
    const draft = page.getByPlaceholder(/^Reply to this session/);
    const original = "Check OLD tomorrow";
    await draft.fill(original);
    await draft.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(6, 9));

    const speech = await startSpeech(daemon);
    expect(await (await speech.preview("Bzz")).json()).toMatchObject({ accepted: true });
    await expect(draft).toHaveValue("Check Bzz tomorrow");
    await captureCard(draft, "spoken-inbox-draft-preview");

    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(inbox).toBeHidden();
    expect(await (await speech.finish("Bzz inbox")).json()).toMatchObject({ accepted: true });
    await expect(inbox).toBeVisible();
    await expect(draft).toHaveValue(original);
    await page.keyboard.press("Escape");
    await expect(inbox).toBeHidden();
    await captureCard(draft, "spoken-inbox-draft-restored");
  } finally {
    listener.stop();
  }
});
