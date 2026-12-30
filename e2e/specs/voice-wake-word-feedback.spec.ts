import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expect, test } from "../fixtures/test.ts";
import { SKINS, textContrast } from "../fixtures/text-contrast.ts";
import { runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { installPracticeModel, test as practiceTest } from "../fixtures/voice-model.ts";
import { openNamesAndRoutingSection, openVoiceTab } from "../fixtures/voice-settings.ts";
import { beListener, enableVoice, sendHello, startSpeech, transcriptSample } from "../fixtures/voice.ts";

// What the dashboard says while the wake word is required (docs/voice.md, "Wake word"): the indicators
// wait for the word and light up when they hear it, and hints, practice and names follow it.

const STYLES = ["status-line", "topbar", "floating", "edge", "composer"] as const;
const WAITING = 'Voice: waiting for "Houston". Mute';
const HEARD = "Voice: listening. Mute";

async function evidence(target: Page | Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-wake-word-feedback");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, name + ".png"), animations: "disabled" });
}

const config = async (page: Page, daemon: DaemonHandle, data: object) =>
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data })).ok()).toBe(true);

async function requireWakeWord(page: Page, daemon: DaemonHandle) {
  await setFeatureFlag(daemon.baseURL, "voice-wake-word", true);
  await config(page, daemon, { wakeWordRequired: true });
}

async function skin(page: Page, name: string) {
  await page.evaluate(name => {
    if (name === "default") delete document.documentElement.dataset.skin;
    else document.documentElement.dataset.skin = name;
  }, name);
}

/** The accessible name of every indicator drawn from here on, however briefly. */
async function recordIndicators(page: Page) {
  await page.evaluate(() => {
    const seen = new Set<string>();
    (window as Window & { indicatorsSeen?: Set<string> }).indicatorsSeen = seen;
    const read = () => { for (const node of document.querySelectorAll("button.vi")) seen.add(node.getAttribute("aria-label")!); };
    read();
    new MutationObserver(read).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-label", "class"] });
  });
  return () => page.evaluate(() => [...(window as Window & { indicatorsSeen?: Set<string> }).indicatorsSeen!]);
}

/** Say `text` word by word, and stop before the final. */
async function speaking(daemon: DaemonHandle, text: string) {
  const speech = await startSpeech(daemon);
  const words = text.split(" ");
  for (let count = 1; count <= words.length; count++) {
    await transcriptSample(daemon, { phase: "words", onset: speech.onset, text: words.slice(0, count).join(" ") });
  }
  return async () => expect((await (await speech.finish(text)).json()).accepted).toBe(true);
}

test("every indicator style waits for the wake word, lights when it is heard, and waits again", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await setupCards(page, daemon, 1);
  const listener = await beListener(daemon);
  try {
    await openVoiceTab(page, "On screen", daemon.baseURL);
    for (const name of ["Top-bar segment", "Floating button", "Edge light", "Composer microphone"]) {
      const box = page.getByRole("checkbox", { name });
      await box.check();
      await expect(box).toBeEnabled();
    }
    await runningAgent(page, daemon, "Will");
    await page.goto(daemon.baseURL);
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").click();
    const indicators = STYLES.map(style => [style, page.locator(`button.vi-${style}`)] as const);
    const status = page.locator("button.vi-status-line");
    const reply = page.locator(".transcript-compose").getByRole("textbox");
    const all = async (name: string) => { for (const [, control] of indicators) await expect(control).toHaveAccessibleName(name); };

    await test.step("without a required word the indicators and the composer read as they always did", async () => {
      await all(HEARD);
      await expect(status).toContainText("Say a name, then your message.");
      await expect(reply).toHaveAccessibleDescription('Message to send… or say "Will, …"');
    });

    await requireWakeWord(page, daemon);
    await all(WAITING);
    await expect(status).toContainText('Waiting for "Houston"');
    await expect(status).toContainText('Say "Houston", a name, then your message.');
    await expect(reply).toHaveAccessibleDescription('Message to send… or say "Houston, Will, …"');
    await expect(page.locator("button.vi-floating")).toHaveCSS("border-top-style", "dashed");
    await expect(page.locator("button.vi-composer")).toHaveCSS("border-top-style", "dashed");

    await test.step("waiting and heard stay readable in every skin", async () => {
      // Read settled colors: a skin change fades some backgrounds, and a reading mid-fade is neither skin's.
      const still = await page.addStyleTag({ content: "*, *::before, *::after { transition: none !important; }" });
      const labels = [status.locator(".vi-word"), status.locator(".vi-action"), page.locator("button.vi-topbar .tb-label"), page.locator("button.vi-edge .vi-word")];
      const readable = async (context: string) => {
        for (const name of SKINS) {
          await skin(page, name);
          for (const label of labels) {
            expect.soft(await textContrast(label), `${context} ${name} ${label}`).toBeGreaterThanOrEqual(4.5);
          }
        }
        await skin(page, "default");
      };
      await readable("waiting");
      const finish = await speaking(daemon, "Houston, Will, run the tests");
      await all(HEARD);
      await readable("heard");
      await finish();
      await all(WAITING);
      await still.evaluate(node => (node as HTMLElement).remove());
    });

    if (process.env.MC_E2E_EVIDENCE) {
      await page.mouse.move(400, 400);
      for (const [name, theme] of [["default", "dark"], ["daylight", "light"]] as const) {
        await skin(page, name);
        // Let the last phrase's cards go first, so the picture shows voice at rest.
        await expect(page.getByRole("complementary", { name: "Live voice transcript" })).toHaveCount(0, { timeout: 30_000 });
        await expect(page.getByRole("button", { name: "Send now" })).toHaveCount(0, { timeout: 30_000 });
        await expect(page.getByText("Sent to Will")).toHaveCount(0, { timeout: 30_000 });
        await evidence(page, `waiting-${theme}`);
        for (const [style, control] of indicators) await evidence(control, `${style}-waiting-${theme}`);
        const finish = await speaking(daemon, "Houston, Will, run the tests");
        await all(HEARD);
        await evidence(page, `heard-${theme}`);
        for (const [style, control] of indicators) await evidence(control, `${style}-heard-${theme}`);
        await finish();
        await all(WAITING);
      }
      await skin(page, "default");
    }

    await test.step("the hint goes while the word is heard, and mute still works", async () => {
      const finish = await speaking(daemon, "Houston, Will");
      await expect(status).toHaveAccessibleName(HEARD);
      await expect(status).not.toContainText("then your message");
      await finish();
      await expect(status).toHaveAccessibleName(WAITING);
      await status.click();
      await all("Voice: muted. Unmute");
      await status.click();
      await all(WAITING);
    });

    await test.step("speech without the word never lights an indicator", async () => {
      const seen = await recordIndicators(page);
      for (const text of ["Will, run the tests", "We should tell somebody that Houston is lovely", "Huston's fine"]) {
        await (await speaking(daemon, text))();
      }
      // One more phrase that does light it proves the recorder was watching.
      expect(await seen()).toEqual([WAITING]);
      const finish = await speaking(daemon, "Houston, Will");
      await expect.poll(seen).toEqual([WAITING, HEARD]);
      await finish();
    });

    await test.step("it still lights with the live transcript off", async () => {
      await config(page, daemon, { showTranscript: false });
      await expect(status).toHaveAccessibleName(WAITING);
      const finish = await speaking(daemon, "Houston, Will, run the tests");
      await all(HEARD);
      await expect(page.getByRole("complementary", { name: "Live voice transcript" })).toHaveCount(0);
      await finish();
      await all(WAITING);
    });

    await test.step("a changed word appears at once", async () => {
      await config(page, daemon, { wakeWord: "Jupiter" });
      await all('Voice: waiting for "Jupiter". Mute');
      await expect(reply).toHaveAccessibleDescription('Message to send… or say "Jupiter, Will, …"');
      await config(page, daemon, { wakeWordRequired: false });
      await all(HEARD);
      await expect(status).toContainText("Say a name, then your message.");
    });
  } finally {
    listener.stop();
  }
});

test("a call sign that sounds like the wake word is refused, and Custom words warns about a form that is the word", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await enableVoice(daemon);
  await setFeatureFlag(daemon.baseURL, "voice-custom-words", true);
  await requireWakeWord(page, daemon);

  await test.step("the separator word example shows the wake word", async () => {
    await openVoiceTab(page, "Listening", daemon.baseURL);
    await expect(page.locator('[data-anchor="voice/separator"]')).toContainText("“Houston, Steve, check the build, bagel, Carol, report status.”");
  });

  await test.step("Custom words", async () => {
    await openNamesAndRoutingSection(page, "Custom words", daemon.baseURL);
    const group = page.getByRole("group", { name: "Custom words" });
    await group.getByRole("button", { name: "Add word" }).click();
    await group.getByRole("textbox", { name: "Word", exact: true }).fill("Hudson");
    await group.getByRole("textbox", { name: "Heard as" }).fill("hugh sten, houston");
    const warning = "“houston” is your wake word. Voice writes “Hudson” before it looks for the wake word, so saying it no longer wakes voice.";
    await expect(group.getByText(warning)).toBeVisible();
    await evidence(group, "custom-words-warning");
    // This word still opens with the wake word, so voice still wakes and the warning does not say otherwise.
    await group.getByRole("textbox", { name: "Word", exact: true }).fill("Houston Echo");
    await expect(group.getByText("“houston” is your wake word. Voice writes “Houston Echo” before it looks for the wake word.")).toBeVisible();
    await expect(group.getByText("no longer wakes voice")).toHaveCount(0);
    await evidence(group, "custom-words-still-wakes");
    await group.getByRole("textbox", { name: "Word", exact: true }).fill("Hudson");
    await expect(group.getByText(warning)).toBeVisible();
    await group.getByRole("button", { name: /^(Save|Add)( word)?$/ }).last().click();
    await expect(group.getByRole("row", { name: /Hudson/ })).toContainText(warning);
    await config(page, daemon, { wakeWordRequired: false });
    await expect(group.getByText(warning)).toHaveCount(0, { timeout: 15_000 });
    await config(page, daemon, { wakeWordRequired: true });
  });

  await test.step("a call sign in the dispatch form", async () => {
    await page.goto(daemon.baseURL);
    await page.getByRole("button", { name: "Dispatch", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
    await page.keyboard.press("Escape");
    await dialog.getByPlaceholder("What should this agent do?").fill("Check the build");
    const advanced = dialog.getByRole("button", { name: /^Advanced/ });
    if (await advanced.getAttribute("aria-expanded") !== "true") await advanced.click();
    await dialog.getByRole("textbox", { name: "Call sign", exact: true }).fill("Hueston");
    // The word is needed again as soon as voice listens, so the field says so whatever voice is doing now.
    const clash = async () => {
      await expect(dialog.getByText("Houston, Hueston, check the build")).toBeVisible();
      await expect(dialog.getByRole("meter", { name: "Distinctiveness" })).toHaveAttribute("aria-valuetext", "0 of 4: Sounds like the wake word");
      await expect(dialog.getByText("Distinctive", { exact: true })).toHaveCount(0);
    };
    await clash();
    const listener = await beListener(daemon);
    try {
      await expect(page.locator("button.vi-status-line")).toContainText('Waiting for "Houston"');
      await clash();
      await config(page, daemon, { muted: true });
      await expect(page.locator("button.vi-status-line")).toContainText("Muted");
      await clash();
      await dialog.getByText("Sounds like the wake word", { exact: true }).first().scrollIntoViewIfNeeded();
      await evidence(page, "call-sign-field-warning-muted");
      // Push-to-talk never needs the word, so the example is plain there.
      await config(page, daemon, { listeningMode: "push-to-talk" });
      await expect(dialog.getByText("Hueston, check the build", { exact: true })).toBeVisible();
      await config(page, daemon, { listeningMode: "always-on", muted: false });
      await clash();
    } finally {
      listener.stop();
    }
    await dialog.getByRole("combobox", { name: "After work" }).selectOption({ label: "None — finish without a Workflow" });
    await dialog.getByRole("button", { name: "Dispatch now" }).click();
    const refusal = "“Hueston” sounds the same as the wake word “Houston”. Choose another call sign, or change the wake word in Settings > Voice > Listening.";
    await expect(page.getByText(refusal).first()).toBeVisible();
    await evidence(page, "call-sign-refused");
    expect(await (await page.request.get(daemon.baseURL + "/api/tasks")).json()).toEqual([]);
  });
});

practiceTest("voice practice shows the wake word where a line needs it, and says when a typed line lacks it", async ({ dashboard: page, daemon, models }) => {
  practiceTest.setTimeout(180_000);
  await enableVoice(daemon);
  await installPracticeModel(daemon, models);
  expect(await sendHello(daemon, { backend: "fluidaudio" })).toBe(200);
  await setupCards(page, daemon, 1);
  await requireWakeWord(page, daemon);
  // Muted: voice cannot listen, and a typed line needs the word all the same.
  await config(page, daemon, { muted: true });
  await page.goto(daemon.baseURL + "/#/voice/practice");
  await expect(page.getByRole("heading", { level: 1, name: "Say the name first" })).toBeVisible();
  // Named "What to type" while voice cannot hear.
  const say = page.getByRole("list", { name: /^What to (say|type)$/ });
  await expect(say).toContainText("Houston, Echo, hello");
  await expect(page.getByText("Start each message with your wake word, Houston, then the name.")).toBeVisible();

  const line = page.getByRole("textbox", { name: "Type a line" });
  await expect(line).toHaveAttribute("placeholder", "Type: Houston, Echo, hello");
  await line.fill("Echo, hello");
  const send = page.getByRole("button", { name: "Send line" });
  await expect(send).toBeEnabled({ timeout: 60_000 });
  await send.click();
  await expect(page.getByRole("alert").filter({ hasText: "Start the line with “Houston”." })).toBeVisible();
  await expect(line).toHaveValue("Echo, hello");
  await evidence(page, "practice-typed-without-word");
  await line.fill("Houston, Echo, hello");
  await send.click();
  await expect(page.getByRole("status").filter({ hasText: "Done. Voice did what this step asks." })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(say.getByRole("listitem")).toHaveText([/Houston, Echo, test$/, /Then say\s*cancel$/]);
  await evidence(page, "practice-cancel-step");
  await page.getByRole("button", { name: "Next", exact: true }).click();
  // Muted, the draft is typed into the box by hand, so it is shown without the word.
  await expect(say.getByRole("listitem")).toHaveText([/focus Echo$/, /any short draft$/, /press Enter/]);
  await expect(say).not.toContainText("Houston");

  await config(page, daemon, { muted: false, listeningMode: "push-to-talk" });
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(say).toContainText("Echo, hello");
  await expect(say).not.toContainText("Houston", { timeout: 15_000 });
});
