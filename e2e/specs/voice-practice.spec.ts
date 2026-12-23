import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Task } from "../../src/shared/types.ts";
import { VOICE_HELLO_LAPSE_MS } from "../../src/shared/voice.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { test as unconfigured } from "../fixtures/test.ts";
import { expect, installPracticeModel, test as modelTest } from "../fixtures/voice-model.ts";
import { expectDashboardReady } from "../fixtures/dashboard-ready.ts";
import { readWithin, recordTrail } from "../fixtures/failure-trail.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { SKINS, textContrast } from "../fixtures/text-contrast.ts";
import { holdToTalk, setupCards } from "../fixtures/voice-cards.ts";
import { heardCellName, openVoiceTab } from "../fixtures/voice-settings.ts";
import { beListener, beVoiceShortcut, enableVoice, listenerDirective, sayAccepted, sendHello, startSpeech, voiceToken } from "../fixtures/voice.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

// Voice practice (docs/voice.md, "Voice practice"): a page of its own at #/voice/practice where the
// operator says one thing at a time to Echo, a scripted practice agent that runs no model, and
// each step passes when the daemon's own router shows it done. Speech here is the fixture
// listener posting text, exactly as the native listener posts a final capture.

const live = { backend: "fluidaudio" } as const;
const test = modelTest.extend({
  dashboard: async ({ dashboard, daemon, models }, provide) => {
    await enableVoice(daemon);
    await installPracticeModel(daemon, models);
    expect(await sendHello(daemon, live)).toBe(200);
    await provide(dashboard);
  },
});
test.describe.configure({ timeout: 180_000 });

/** Review screenshots, only when `MC_E2E_EVIDENCE` asks for them, into the gitignored artifacts folder. */
async function evidence(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-practice");
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

const DONE = "Done. Voice did what this step asks.";
const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });
const done = (page: Page) => page.getByRole("status").filter({ hasText: DONE });

async function practiceTasks(daemon: DaemonHandle): Promise<Task[]> {
  const tasks = await (await fetch(`${daemon.baseURL}/api/tasks`)).json() as Task[];
  return tasks.filter((task) => task.labels.includes("voice-practice"));
}

function trackPracticeStarts(page: Page): () => number {
  let starts = 0;
  page.on("request", request => {
    if (request.url().endsWith("/api/tours/voice-practice/start")) starts++;
  });
  return () => starts;
}

async function openFromPalette(page: Page): Promise<void> {
  await page.keyboard.press("Meta+k");
  const palette = page.getByRole("dialog", { name: "Search everything" });
  await palette.getByRole("combobox").fill("Practice voice");
  await palette.getByRole("option", { name: /Start Practice voice, command/ }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/voice/practice");
}

/** Wait until the roster has Echo running and Nova stopped, and the page has seen it. */
async function practiceReady(page: Page, daemon: DaemonHandle): Promise<void> {
  await expect.poll(async () => {
    const { state } = await (await fetch(`${daemon.baseURL}/api/voice/mute`)).json() as { state: { roster: { name: string; state: string }[] } };
    return state.roster.filter((row) => row.name === "Echo" || row.name === "Nova").map((row) => `${row.name} ${row.state}`).sort();
  }, { timeout: 60_000 }).toEqual(["Echo running", "Nova not-running"]);
  await expect(page.getByText(/^Starting /)).toBeHidden();
  await expect(page.getByText(/^Waiting for Echo to join the fleet/)).toBeHidden();
}

async function next(page: Page, title: string): Promise<void> {
  await expect(done(page)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(heading(page, title)).toBeVisible();
}

test("every step passes by voice through the real router, and Practise again starts over", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 3);
  const starts = trackPracticeStarts(page);
  const listener = await beListener(daemon, live);
  try {
    await test.step("the palette opens the practice page, which launches Echo and Nova", async () => {
      await openFromPalette(page);
      await expect(heading(page, "Say the name first")).toBeVisible();
      await expect(page.getByText("Practice voice · step 1 of 9")).toBeVisible();
      await practiceReady(page, daemon);
      await expect.poll(async () => (await practiceTasks(daemon)).map((task) => task.callSign).sort()).toEqual(["Echo", "Nova"]);
      await expect(page.getByRole("list", { name: "What to say" })).toContainText("Echo, hello");
    });

    await test.step("the first step says how voice listens, with the Settings > Voice control to change it", async () => {
      const listen = page.getByRole("region", { name: "How voice listens" });
      await expect(listen.getByRole("status")).toContainText("You are in Always-on.");
      await expect(listen.getByRole("combobox", { name: "Listening mode" })).toHaveValue("always-on");
      // Always-on has no push-to-talk key to bind; that row appears with the mode.
      await expect(listen.getByText("Push-to-talk hotkey")).toHaveCount(0);
      await evidence(page, "step-1-address-always-on");
    });

    await test.step("address Echo by name", async () => {
      await sayAccepted(daemon, "Echo, hello", live);
      await expect(page.getByLabel("Echo's reply")).toContainText(/I heard: "hello/i, { timeout: 30_000 });
      await expect(done(page)).toBeVisible({ timeout: 30_000 });
      await evidence(page, "1-address-passed");
      await next(page, "Cancel before it sends");
    });

    await test.step("cancel during the countdown", async () => {
      // Always-on: one breath, no push-to-talk sequence.
      await expect(page.getByText(/separate inputs/)).toHaveCount(0);
      const lines = page.getByRole("list", { name: "What to say" }).getByRole("listitem");
      await expect(lines).toHaveText([/^Say\s*Echo, test$/, /^Then say\s*cancel$/]);
      await evidence(page, "step-2-cancel-always-on");
      await sayAccepted(daemon, "Echo, test", live);
      await sayAccepted(daemon, "cancel", live);
      await next(page, "Focus, then dictate");
    });

    await test.step("focus Echo keeps the page and puts the caret in its box, then dictate a draft", async () => {
      const box = page.getByRole("textbox", { name: "Message to Echo" });
      const reported = page.waitForResponse((response) => response.ok() && response.url().endsWith("/api/voice/open-cards")
        && Boolean(response.request().postDataJSON().dictationTarget));
      await sayAccepted(daemon, "focus Echo", live);
      await expect(box).toBeFocused();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/voice/practice");
      await reported;
      const speech = await startSpeech(daemon, live.backend);
      for (const preview of ["Ship", "Ship the fix"]) expect((await (await speech.preview(preview)).json()).accepted).toBe(true);
      expect((await (await speech.finish("Ship the fix.")).json()).accepted).toBe(true);
      await expect(box).toHaveValue(/^Ship the fix\.?$/);
      // The step says how to send, and has its own Send button beside Enter.
      await expect(page.getByRole("list", { name: "What to say" })).toContainText("press Enter, or choose Send");
      await evidence(page, "step-3-focus-send");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(box).toHaveValue("");
      await next(page, "Hear the answer");
    });

    await test.step("hear the reply: Echo's answer is shown", async () => {
      await sayAccepted(daemon, "Echo, what time is it on the moon? Answer aloud.", live);
      await expect(page.getByLabel("Echo's reply")).toContainText("forty-two", { timeout: 30_000 });
      await next(page, "Rescue a lost message");
    });

    await test.step("resend a message Nova never received to Echo", async () => {
      await sayAccepted(daemon, "Nova, check the build", live);
      await expect(page.getByText("Nobody received that. Now send it on.")).toBeVisible({ timeout: 30_000 });
      await sayAccepted(daemon, "send that to Echo", live);
      await next(page, "See what voice heard");
    });

    await test.step("Recently heard is shown on the page", async () => {
      const heard = page.getByRole("region", { name: "Recently heard" });
      await expect(heard.getByRole("row").filter({ hasText: "Nova, check the build" })).toBeVisible();
      await expect(heard.getByRole("row").filter({ hasText: "send that to Echo" })).toBeVisible();
      // Each header sits over its column, and the words heard get the widest one.
      const table = heard.getByRole("table", { name: "Recently heard utterances" });
      const row = table.getByRole("row").filter({ hasText: "Nova, check the build" });
      const titles = ["Ago", "Heard", "Matched", "Decided by", "Outcome"];
      const heads = await Promise.all(titles.map((name) => table.getByRole("columnheader", { name, exact: true }).boundingBox()));
      const cells = await Promise.all(titles.map((_, at) => row.getByRole("cell").nth(at).boundingBox()));
      for (const [at, title] of titles.entries()) {
        expect(Math.abs(heads[at]!.x - cells[at]!.x), `${title} lines up`).toBeLessThan(1);
        expect(Math.abs(heads[at]!.width - cells[at]!.width), `${title} is as wide as its cells`).toBeLessThan(1);
      }
      const tableBox = (await table.boundingBox())!;
      expect(heads[1]!.width, "Heard is the widest column").toBe(Math.max(...heads.map((head) => head!.width)));
      expect(heads[1]!.width / tableBox.width).toBeGreaterThan(0.35);
      await evidence(page, "step-6-recently-heard");
      await page.getByRole("button", { name: "I found it" }).click();
      await expect(heading(page, "Two messages in one breath")).toBeVisible();
    });

    await test.step("the separator word splits one capture into two messages", async () => {
      await expect(page.getByRole("list", { name: "What to say" })).toContainText("Echo, one, bagel, Echo, two");
      // Only Push-to-talk shows the loud note.
      await expect(page.getByText(/You are in Push-to-talk/)).toHaveCount(0);
      await sayAccepted(daemon, "Echo, one, bagel, Echo, two", live);
      await next(page, "Answer a question");
    });

    await test.step("Echo's question opens in the inbox, selected, and a bare \"option B\" answers it and moves on", async () => {
      await expect(page.getByRole("list", { name: "What to say" })).toContainText("option B");
      await expect(page.getByRole("list", { name: "What to say" })).not.toContainText("Echo, option B");
      // The card-fill preview stays off here: the practice question takes the option alone anyway.
      await expect(page.getByRole("list", { name: "What to say" }).getByRole("listitem").nth(1)).toHaveText(/Then say\s*option B$/);
      // The inbox reports the question as an open card, so unnamed speech answers it.
      const drawn = page.waitForResponse((response) => response.ok() && response.url().endsWith("/api/voice/open-cards")
        && (response.request().postDataJSON() as { cards: { kind: string }[] }).cards.some((card) => card.kind === "question"));
      await sayAccepted(daemon, "Echo, ask me a question", live);
      const inbox = page.getByRole("dialog", { name: "Attention inbox" });
      await expect(inbox).toBeVisible({ timeout: 30_000 });
      await expect(inbox).toContainText("Which colour should the practice button be?");
      // The question's own description says what to say.
      await expect(inbox).toContainText('say "option B"');
      await expect(inbox.getByRole("radio", { name: /Blue/ })).toBeVisible();
      await evidence(page, "step-8-question-in-inbox");
      await drawn;
      await sayAccepted(daemon, "option B", live);
      await expect(heading(page, "Make it yours")).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText(/Say “Inbox” on its own to open your Inbox/)).toBeVisible();
      await expect(inbox).toBeHidden();
      await expect(page.getByRole("listitem", { name: /Answer a question: passed/ })).toBeVisible();
      await evidence(page, "step-9-inbox-command");
    });

    await test.step("Finish closes the agents and a settings round trip stays finished until Practise again", async () => {
      await page.getByRole("button", { name: "Finish", exact: true }).click();
      await expect(heading(page, "You finished voice practice")).toBeVisible();
      await expect(page.getByText("You passed every step.")).toBeVisible();
      await evidence(page, "4-finished");
      await expect.poll(async () => (await practiceTasks(daemon)).every((task) => ["done", "cancelled"].includes(task.status)),
        { timeout: 30_000 }).toBe(true);
      expect(starts()).toBe(1);
      await page.getByRole("button", { name: "Voice settings" }).click();
      await expect(page.getByRole("combobox", { name: "Listening mode" })).toBeVisible();
      await page.getByRole("button", { name: "Return to voice practice" }).click();
      await expect(heading(page, "You finished voice practice")).toBeVisible();
      await expect(page.getByText("You passed every step.")).toBeVisible();
      await expect(page.getByText("The practice agents are closed.")).toBeVisible();
      expect(starts()).toBe(1);
      await evidence(page, "finished-after-settings");
      await page.getByRole("button", { name: "Practise again" }).click();
      await expect(heading(page, "Say the name first")).toBeVisible();
      await practiceReady(page, daemon);
      expect(starts()).toBe(2);
    });
  } finally {
    listener.stop();
  }
});

test("a granted listener starts practice despite an unavailable shell, listener loss keeps the same agents for typing, and Voice off closes them", async ({ dashboard: page, daemon }, testInfo) => {
  // Failure only: when the typed line never appears, say whether the daemon lapsed the listener
  // and whether the page's stream carried it. Neither route needs request body inspection.
  const trail = recordTrail(page, new Map([["/events", null], ["/api/voice/mute", null]]));
  await setupCards(page, daemon, 1);
  const listener = await beListener(daemon, live);
  let listenerStoppedAt = 0;
  try {
    const report = await fetch(daemon.baseURL + "/voice/shell-report", {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
      body: JSON.stringify({ microphone: "unknown", capabilities: { microphone: { available: false, reason: "unknown" } } }),
    });
    expect(report.ok).toBe(true);
    await openFromPalette(page);
    await expect(heading(page, "Say the name first")).toBeVisible();
    const snapshot = await page.request.get(daemon.baseURL + "/api/voice/mute");
    expect((await snapshot.json()).state).toMatchObject({
      mode: "listening", listenerMicrophone: "granted", capabilities: { microphone: { available: false } },
    });
    await practiceReady(page, daemon);
  } finally {
    listener.stop();
    listenerStoppedAt = Date.now();
  }
  const agents = await practiceTasks(daemon);
  expect(agents.map(task => task.callSign).sort()).toEqual(["Echo", "Nova"]);
  const ids = agents.map(task => task.id).sort();
  // Let the daemon expire the real listener lease and publish the change to the open page.
  const line = page.getByRole("textbox", { name: "Type a line" });
  try {
    await expect(line).toBeVisible({ timeout: VOICE_HELLO_LAPSE_MS + 15_000 });
  } catch (failure) {
    const state = await readWithin(async () => {
      const { state: daemonState } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
      return {
        sinceListenerStopMs: Date.now() - listenerStoppedAt,
        daemon: { mode: daemonState.mode, reasons: daemonState.reasons, listenerMicrophone: daemonState.listenerMicrophone },
        voiceButton: await page.getByRole("button", { name: /^Voice:/ }).first().getAttribute("aria-label"),
      };
    });
    const body = JSON.stringify({ state, traffic: trail.lines }, null, 2);
    await testInfo.attach("voice-practice-listener-lapse", { body, contentType: "application/json" });
    console.log("FAILURE TRAIL voice-practice-listener-lapse\n" + body);
    throw failure;
  }
  expect((await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json()).state.reasons).toContain("listener");
  await line.fill("Echo, hello");
  await page.getByRole("button", { name: "Send line" }).click();
  await expect(done(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel("Echo's reply")).toContainText(/I heard: "hello/i, { timeout: 30_000 });
  expect((await practiceTasks(daemon)).map(task => task.id).sort()).toEqual(ids);
  await evidence(page, "listener-lost-typed");
  expect((await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "voice", enabled: false },
  })).ok()).toBe(true);
  await expect(heading(page, "Get ready for voice")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Voice addressing is off" })).toBeVisible();
  await expect(line).toHaveCount(0);
  await expect.poll(async () => {
    const tasks = await practiceTasks(daemon);
    return tasks.filter(task => ["done", "cancelled"].includes(task.status)).map(task => task.id).sort();
  }, { timeout: 30_000 }).toEqual(ids);
  await expect(page.getByRole("button", { name: /Listening mode · Always-on/ })).toBeVisible();
  await evidence(page, "active-voice-off");
});

test("pending microphone permission opens practice without asking the desktop for access", async ({ dashboard: page, daemon }) => {
  let requests = 0;
  const muteWrites: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/voice/mute")) muteWrites.push(request.url());
  });
  await page.exposeFunction("fixtureAskMicrophone", () => {
    requests++;
    return "checked";
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, "missionDesktop", { configurable: true, value: {
      ...window.missionDesktop, isDesktop: true, onOpenSettings: () => () => {},
      fixVoiceMicrophone: () => Reflect.get(window, "fixtureAskMicrophone")(),
      checkVoiceMicrophone: async () => "checked",
    } });
  });
  expect(await sendHello(daemon, { ...live, microphone: "not-determined" })).toBe(200);
  await page.reload();
  await expectDashboardReady(page);
  await openFromPalette(page);
  await expect(page.getByRole("heading", { name: "Allow microphone access" })).toBeVisible();
  await expect(page.getByText(/choose Ask macOS/)).toBeVisible();
  const footer = page.locator("button.vi-status-line");
  await expect(footer).toHaveAccessibleName("Voice: not listening. Open Setup");
  await expect(footer).not.toContainText("Say a name, then your message.");
  await evidence(page, "pending-desktop");
  await footer.click();
  await expect(page).toHaveURL(/#\/settings\/setup$/);
  await expect(page.getByRole("navigation", { name: "Setup families" }).getByRole("button", { name: /^Voice:/ }))
    .toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("button", { name: "Ask macOS" })).toBeVisible();
  await evidence(page, "blocked-footer-setup");
  await page.getByRole("button", { name: "Return to voice practice" }).click();
  await expect(page.getByRole("heading", { name: "Allow microphone access" })).toBeVisible();
  expect(muteWrites).toEqual([]);
  expect(await practiceTasks(daemon)).toEqual([]);
  expect(requests).toBe(0);
  expect(await sendHello(daemon, live)).toBe(200);
  await expect(footer).toHaveAccessibleName("Voice: listening. Mute");
  await expect(footer).toContainText("Say a name, then your message.");
  await expect(heading(page, "Say the name first")).toBeVisible();
  await practiceReady(page, daemon);
  expect(requests).toBe(0);
  await evidence(page, "granted-desktop");
});

test("losing microphone permission mid-step switches to typing and restores speech without restarting practice", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  const starts = trackPracticeStarts(page);
  await openFromPalette(page);
  await practiceReady(page, daemon);
  const agents = async () => (await practiceTasks(daemon)).map(task => task.id).sort();
  const ids = await agents();
  expect(ids).toHaveLength(2);
  const listen = page.getByRole("region", { name: "How voice listens" });
  await expect(listen).toContainText("just speak");
  expect(await sendHello(daemon, { ...live, microphone: "not-determined" })).toBe(200);
  const snapshot = await page.request.get(daemon.baseURL + "/api/voice/mute");
  expect((await snapshot.json()).state).toMatchObject({ mode: "listening", listenerMicrophone: "not-determined" });
  const footer = page.locator("button.vi-status-line");
  await expect(footer).toHaveAccessibleName("Voice: not listening. Open Setup");
  await expect(listen).not.toContainText("just speak");
  await expect(heading(page, "Type the name first")).toBeVisible();
  await expect(page.getByRole("list", { name: "What to say" })).toHaveCount(0);
  const lines = page.getByRole("list", { name: "What to type" });
  await expect(lines).toContainText("Echo, hello");
  const line = page.getByRole("textbox", { name: "Type a line" });
  await line.fill("Echo, hello");
  await evidence(page, "permission-lost-typing");
  await page.getByRole("button", { name: "Send line" }).click();
  await next(page, "Cancel before it sends");
  await expect(lines.getByRole("listitem")).toHaveText([/^Type\s*Echo, test$/, /^Then type\s*cancel$/]);
  const passed = page.getByRole("listitem", { name: /Say the name first: passed/ });
  await expect(passed).toBeVisible();
  expect(await agents()).toEqual(ids);
  expect(await sendHello(daemon, live)).toBe(200);
  await expect(footer).toHaveAccessibleName("Voice: listening. Mute");
  await expect(page.getByRole("list", { name: "What to say" })).toContainText("Echo, test");
  await expect(line).toHaveCount(0);
  await expect(passed).toBeVisible();
  await practiceReady(page, daemon);
  expect(await agents()).toEqual(ids);
  expect(starts()).toBe(1);
  await evidence(page, "permission-restored-step-two");

  await test.step("Make it yours still offers Finish without asking for a spoken Inbox command", async () => {
    for (let step = 2; step < 9; step++) {
      await page.getByRole("button", { name: "Next", exact: true }).click();
    }
    const inbox = page.getByText(/Say “Inbox” on its own/);
    await expect(inbox).toBeVisible();
    expect(await sendHello(daemon, { ...live, microphone: "not-determined" })).toBe(200);
    await expect(footer).toHaveAccessibleName("Voice: not listening. Open Setup");
    await expect(heading(page, "Make it yours")).toBeVisible();
    await expect(inbox).toHaveCount(0);
    await expect(page.getByText(/You can finish practice without speaking/)).toBeVisible();
    await expect(passed).toBeVisible();
    await expect(page.getByRole("listitem", { name: /Answer a question: skipped/ })).toBeVisible();
    expect(await agents()).toEqual(ids);
    await evidence(page, "permission-lost-final");
    await page.getByRole("button", { name: "Finish", exact: true }).click();
    await expect(heading(page, "You finished voice practice")).toBeVisible();
    expect(starts()).toBe(1);
  });
});

test("a Push-to-talk hold without microphone access keeps typing before and after the listener polls", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } })).ok()).toBe(true);
  const snapshot = async () => (await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json()).state;
  const shortcut = await beVoiceShortcut(daemon, await snapshot());
  const starts = trackPracticeStarts(page);
  try {
    await openFromPalette(page);
    await practiceReady(page, daemon);
    const listen = page.getByRole("region", { name: "How voice listens" });
    await expect(listen).toContainText("while you say each line");
    expect(await sendHello(daemon, { ...live, microphone: "not-determined" })).toBe(200);
    await expect(heading(page, "Type the name first")).toBeVisible();
    await shortcut.set(true);
    const line = page.getByRole("textbox", { name: "Type a line" });
    const expectTyping = async (block: "listener" | "microphone", feedback: string) => {
      expect(await snapshot()).toMatchObject({ mode: "push-to-talk", listenerMicrophone: "not-determined", pushToTalkBlocked: block });
      await expect(page.locator(".vi-status-line")).toContainText(feedback);
      await expect(heading(page, "Type the name first")).toBeVisible();
      await expect(listen).not.toContainText("while you say each line");
      await expect(page.getByRole("list", { name: "What to say" })).toHaveCount(0);
      await expect(page.getByRole("list", { name: "What to type" })).toContainText("Echo, hello");
      await expect(line).toBeEditable();
    };
    await expectTyping("listener", "The voice listener is not ready.");
    await line.fill("Echo, hello");
    await evidence(page, "listener-blocked-hold");
    // The first directive poll changes the hold feedback but does not grant permission.
    expect((await listenerDirective(daemon)).capture).toBe(false);
    await expectTyping("microphone", "The voice listener has no microphone access.");
    await expect(line).toHaveValue("Echo, hello");
    await expect(page.getByRole("button", { name: "Send line" })).toBeEnabled();
    expect(starts()).toBe(1);
    await evidence(page, "microphone-blocked-hold");
  } finally {
    shortcut.stop();
  }
});

test("a live desktop denial shows System Settings alongside the listener's own microphone requirements", async ({ dashboard: page, daemon }) => {
  const report = await fetch(daemon.baseURL + "/voice/shell-report", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
    body: JSON.stringify({ microphone: "denied", capabilities: { microphone: { available: false, reason: "denied" } } }),
  });
  expect(report.ok).toBe(true);
  expect(await sendHello(daemon, { ...live, microphone: "restricted" })).toBe(200);
  await openFromPalette(page);
  const denial = page.getByRole("heading", { name: "Microphone access is denied" });
  const settings = page.getByText(/desktop app.*System Settings.*Microphone/);
  await expect(denial).toBeVisible();
  await expect(settings).toBeVisible();
  await expect(page.getByText(/Ask your administrator/)).toBeVisible();
  await evidence(page, "denied-restricted");
  expect(await sendHello(daemon, { ...live, microphone: "not-determined" })).toBe(200);
  await expect(page.getByText(/choose Ask macOS/)).toBeVisible();
  await expect(settings).toBeVisible();
  await evidence(page, "denied-pending");
  expect(await sendHello(daemon, live)).toBe(200);
  await expect(page.getByText(/choose Ask macOS/)).toHaveCount(0);
  await expect(denial).toBeVisible();
  await expect(settings).toBeVisible();
  expect((await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json()).state.reasons).toContain("microphone");
  await evidence(page, "denied-granted");
  expect(await practiceTasks(daemon)).toEqual([]);
});

test("Push-to-talk without a confirmed shortcut gates practice until Check listening mode switches to Always-on", async ({ dashboard: page, daemon }) => {
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } })).ok()).toBe(true);
  await resumeAt(page, "cancel");
  const starts = trackPracticeStarts(page);
  const listener = await beListener(daemon, live);
  try {
    await openFromPalette(page);
    const blocked = page.getByRole("heading", { name: "Push-to-talk needs a shortcut" });
    await expect(blocked).toBeVisible();
    await expect(page.getByText("Practice voice · step 2 of 9")).toBeVisible();
    await expect(page.getByRole("list", { name: "What to say" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Listening mode · Push-to-talk" })).toBeVisible();
    expect(await practiceTasks(daemon)).toEqual([]);
    await evidence(page, "shortcut-required");
    await page.getByRole("button", { name: "Check listening mode" }).click();
    await expect(page).toHaveURL(/#\/settings\/voice$/);
    await expect(page.getByRole("combobox", { name: "Listening mode" })).toHaveValue("push-to-talk");
    await expect(page.locator('[data-anchor="voice/listening-mode"]')).toHaveClass(/settings-flash/);
    await evidence(page, "shortcut-settings");
    await page.getByRole("button", { name: "Return to voice practice" }).click();
    await expect(blocked).toBeVisible();
    expect(await practiceTasks(daemon)).toEqual([]);
    await page.getByRole("button", { name: "Check listening mode" }).click();
    const saved = page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith("/api/voice/config") && response.ok());
    await page.getByRole("combobox", { name: "Listening mode" }).selectOption("always-on");
    await saved;
    expect(starts()).toBe(0);
    await page.getByRole("button", { name: "Return to voice practice" }).click();
    await expect(heading(page, "Cancel before it sends")).toBeVisible();
    await expect(page.getByRole("listitem", { name: /Say the name first: passed/ })).toBeVisible();
    await practiceReady(page, daemon);
    expect(starts()).toBe(1);
    expect((await practiceTasks(daemon)).map(task => task.callSign).sort()).toEqual(["Echo", "Nova"]);
    await evidence(page, "shortcut-resolved");
  } finally {
    listener.stop();
  }
});

const testWithLiveListener = test.extend({
  dashboard: async ({ dashboard, daemon }, provide) => {
    // Keep the listener live across exit and resume. A single hello expires and changes the
    // first step's heading to “Type the name first”, even though Reset progress worked.
    const listener = await beListener(daemon, live);
    try {
      await provide(dashboard);
    } finally {
      listener.stop();
    }
  },
});

testWithLiveListener("while muted the lines are typed, routed the same way, and progress resumes after leaving", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { muted: true } })).ok()).toBe(true);
  await openFromPalette(page);
  await practiceReady(page, daemon);
  await test.step("voice that cannot hear offers the typed fallback", async () => {
    await expect(page.getByText(/cannot hear you right now/)).toBeVisible();
    const line = page.getByRole("textbox", { name: "Type a line" });
    await line.fill("Echo, hello");
    await page.getByRole("button", { name: "Send line" }).click();
    await expect(done(page)).toBeVisible({ timeout: 30_000 });
    const heard = await (await fetch(`${daemon.baseURL}/api/voice/heard`)).json() as { entries: { text: string; typed?: boolean; matchedName: string | null }[] };
    expect(heard.entries.find((entry) => entry.text === "Echo, hello")).toMatchObject({ typed: true, matchedName: "Echo" });
  });

  await test.step("a typed line for a name outside the practice reaches nobody", async () => {
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(heading(page, "Cancel before it sends")).toBeVisible();
    const line = page.getByRole("textbox", { name: "Type a line" });
    await line.fill("Steve, check the build");
    await page.getByRole("button", { name: "Send line" }).click();
    await expect(page.getByText(/Voice heard “Steve, check the build” \(typed\)/)).toBeVisible();
    await evidence(page, "5-typed-fallback-miss");
  });

  await test.step("Next and Back move through every step without passing it, and keep the practice agents", async () => {
    // Already on the cancel step: Next goes on from there.
    const titles = ["Cancel before it sends", "Focus, then dictate", "Hear the answer", "Rescue a lost message", "See what voice heard",
      "Two messages in one breath", "Answer a question", "Make it yours"];
    for (const title of titles.slice(1)) {
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await expect(heading(page, title)).toBeVisible();
    }
    await expect(page.getByText("Practice voice · step 9 of 9")).toBeVisible();
    await expect(page.getByRole("button", { name: "Next", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Finish", exact: true })).toBeVisible();
    await expect(page.getByRole("listitem", { name: /Answer a question: skipped/ })).toBeVisible();
    await expect(page.getByRole("listitem", { name: /Say the name first: passed/ })).toBeVisible();
    for (const title of [...titles].reverse().slice(1)) {
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await expect(heading(page, title)).toBeVisible();
    }
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(heading(page, "Say the name first")).toBeVisible();
    await expect(page.getByRole("button", { name: "Back", exact: true })).toHaveCount(0);
    // The first step stays passed after going back to it, and the agents were never closed.
    await expect(done(page)).toBeVisible();
    expect((await practiceTasks(daemon)).every((task) => !["done", "cancelled"].includes(task.status))).toBe(true);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(heading(page, "Cancel before it sends")).toBeVisible();
  });

  await test.step("Exit closes the practice agents, and returning resumes at the saved step", async () => {
    await page.getByRole("button", { name: "Exit practice" }).click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/fleet");
    await expect.poll(async () => (await practiceTasks(daemon)).every((task) => ["done", "cancelled"].includes(task.status)),
      { timeout: 30_000 }).toBe(true);
    await page.goto(`${daemon.baseURL}/#/voice/practice`);
    // Next skipped every step to the last; resuming opens the first one neither passed nor skipped.
    await expect(heading(page, "Make it yours")).toBeVisible();
    await practiceReady(page, daemon);
    await page.getByRole("button", { name: "Reset progress" }).click();
    await expect(heading(page, "Say the name first")).toBeVisible();
  });

  await test.step("the first step switches to Push-to-talk with the Settings > Voice control itself", async () => {
    const listen = page.getByRole("region", { name: "How voice listens" });
    await listen.getByRole("combobox", { name: "Listening mode" }).selectOption("push-to-talk");
    await expect(listen.getByRole("status")).toContainText("You are in Push-to-talk.");
    await expect(listen.getByText("Push-to-talk hotkey")).toBeVisible();
    await expect.poll(async () => (await (await fetch(`${daemon.baseURL}/api/voice/config`)).json() as { config: { listeningMode: string } }).config.listeningMode)
      .toBe("push-to-talk");
    await listen.getByRole("combobox", { name: "Listening mode" }).selectOption("always-on");
    await expect(listen.getByRole("status")).toContainText("You are in Always-on.");
  });
});

/** One heard row far longer than the column, with an unbroken token, for the wrapping checks. */
function longHeardEntry() {
  const text = "Echo, " + "please check the deployment pipeline for the staging cluster and tell me whether the migration ran, ".repeat(3)
    + "then-look-at-this-very-long-unbroken-token-that-has-no-spaces-anywhere-in-it-at-all";
  const detail = "Nova isn't running. Nothing was sent. " + "This detail goes on long enough to need several lines in the outcome column. ".repeat(2);
  return { text, detail, entries: [
    { id: "long-heard-1", time: Date.now() - 5_000, text, outcome: "not-running", rule: "exact", matchedName: "Nova", pauseMs: null, detail },
    // The longest Decided by label, with the operator-selection suffix: it has to wrap in its own column.
    { id: "long-rule-1", time: Date.now() - 4_000, text: "check the build", outcome: "sent", rule: "unaddressed-hold",
      matchedName: "Nova", pauseMs: null, detail: "picked" },
  ] };
}

/** The long Decided by label wraps inside its column and stops short of Outcome. */
async function expectLongRuleWraps(page: Page): Promise<void> {
  const table = page.getByRole("region", { name: "Recently heard" }).getByRole("table", { name: "Recently heard utterances" });
  const cells = table.getByRole("row").filter({ hasText: "check the build" }).getByRole("cell");
  const rule = cells.nth(3);
  await expect(rule).toHaveText("push-to-talk without a clear recipient · operator selection");
  const [scroll, client] = await rule.evaluate((cell) => [cell.scrollWidth, cell.clientWidth]);
  expect(scroll, "Decided by keeps its label inside its column").toBeLessThanOrEqual(client + 1);
  // The label's own text: how many lines it takes, and where its rightmost glyph ends.
  const [lines, textRight] = await rule.evaluate((cell) => {
    const range = document.createRange();
    range.selectNodeContents(cell);
    const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
    return [new Set(rects.map((rect) => Math.round(rect.top))).size, Math.max(...rects.map((rect) => rect.right))];
  });
  expect(lines, "the label wraps onto more lines").toBeGreaterThan(1);
  // No text from Decided by runs into Outcome.
  expect(textRight).toBeLessThanOrEqual((await cells.nth(4).boundingBox())!.x + 1);
}

/** Every cell of the long row wraps inside its column: nothing overflows, and every word is there. */
async function expectLongRowWraps(page: Page, text: string, detail: string): Promise<void> {
  const heard = page.getByRole("region", { name: "Recently heard" });
  const table = heard.getByRole("table", { name: "Recently heard utterances" });
  const row = table.getByRole("row").filter({ hasText: "then-look-at-this-very-long-unbroken-token" });
  await expect(row).toBeVisible();
  const cells = row.getByRole("cell");
  // Settings > Voice adds the Fix a word button custom words (on by default) offers on a spoken row.
  await expect(cells.nth(1)).toHaveAccessibleName(heardCellName(text));
  await expect(cells.nth(4)).toContainText(detail.trim());
  for (let at = 0; at < 5; at += 1) {
    const [scroll, client] = await cells.nth(at).evaluate((cell) => [cell.scrollWidth, cell.clientWidth]);
    expect(scroll, `cell ${at} keeps its text inside its column`).toBeLessThanOrEqual(client + 1);
  }
  // The words wrap onto several lines rather than running out of the column.
  const lineHeight = await cells.nth(1).evaluate((cell) => parseFloat(getComputedStyle(cell).lineHeight));
  expect((await cells.nth(1).boundingBox())!.height).toBeGreaterThan(lineHeight * 3);
  const headWidth = (await table.getByRole("columnheader", { name: "Heard", exact: true }).boundingBox())!.width;
  expect(Math.abs((await cells.nth(1).boundingBox())!.width - headWidth), "the long row keeps the column's width").toBeLessThan(1);
}

test("long words heard and long Decided by labels wrap inside their columns, on the practice page and in Settings > Voice", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  const { text, detail, entries } = longHeardEntry();
  await page.route("**/api/voice/heard", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ entries }) }));
  await resumeAt(page, "heard");
  await openFromPalette(page);
  await expect(heading(page, "See what voice heard")).toBeVisible();
  await expectLongRowWraps(page, text, detail);
  await expectLongRuleWraps(page);
  await evidence(page, "long-label-practice-heard");
  await page.getByRole("button", { name: "Exit practice" }).click();
  await openVoiceTab(page, "Recently heard", daemon.baseURL);
  await expectLongRowWraps(page, text, detail);
  await expectLongRuleWraps(page);
  await evidence(page, "long-label-settings-heard");
});

/** Ask Echo for its question by voice and wait until the inbox reports it as the open card. */
async function askForQuestion(page: Page, daemon: DaemonHandle): Promise<void> {
  const drawn = page.waitForResponse((response) => response.ok() && response.url().endsWith("/api/voice/open-cards")
    && (response.request().postDataJSON() as { cards: { kind: string }[] }).cards.some((card) => card.kind === "question"));
  await sayAccepted(daemon, "Echo, ask me a question", live);
  await expect(page.getByRole("dialog", { name: "Attention inbox" })).toBeVisible({ timeout: 30_000 });
  await drawn;
}

test("regression: a bare \"option B\" that Echo thanks you for passes the question step instead of leaving it stuck", async ({ dashboard: page, daemon }) => {
  // The operator's report: Echo said "Thanks, you picked Blue." and step 8 never passed. A bare answer
  // matches no agent in Recently heard, so a pass that waited for one matched to Echo never came.
  await setupCards(page, daemon, 1);
  const listener = await beListener(daemon, live);
  try {
    expect((await page.request.put(daemon.baseURL + "/api/feature-flags", { data: { kind: "flag", id: "voice-card-fill", enabled: true } })).ok()).toBe(true);
    await resumeAt(page, "question");
    await openFromPalette(page);
    await expect(heading(page, "Answer a question")).toBeVisible();
    await practiceReady(page, daemon);
    await askForQuestion(page, daemon);
    const hint = page.getByRole("dialog", { name: "Attention inbox" }).locator(".vh-foot");
    await expect(hint).toHaveText("Say option B. Focus the answer field to dictate your answer.");
    await hint.scrollIntoViewIfNeeded();
    await evidence(page, "step-8-card-fill-on");
    await sayAccepted(daemon, "option B", live);
    // The cause, as the router records it: a delivered voice answer with no agent matched.
    await expect.poll(async () => {
      const heard = await (await fetch(`${daemon.baseURL}/api/voice/heard`)).json() as { entries: { text: string; rule: string; outcome: string; matchedName: string | null }[] };
      const entry = heard.entries.find((candidate) => candidate.text === "option B");
      return entry && `${entry.rule} ${entry.outcome} ${entry.matchedName}`;
    }, { timeout: 30_000 }).toBe("voice-answer sent null");
    await expect(heading(page, "Make it yours")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("listitem", { name: /Answer a question: passed/ })).toBeVisible();
  } finally {
    listener.stop();
  }
});

test("with Voice card fill without a name off, the default, a bare \"option B\" still answers the practice question", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  const listener = await beListener(daemon, live);
  try {
    await resumeAt(page, "question");
    await openFromPalette(page);
    await expect(heading(page, "Answer a question")).toBeVisible();
    await practiceReady(page, daemon);
    await expect(page.getByRole("list", { name: "What to say" }).getByRole("listitem").nth(1)).toHaveText(/Then say\s*option B$/);
    await askForQuestion(page, daemon);
    // Echo's own message and the inbox's voice hint name the same words, without a call sign.
    await expect(page.getByLabel("Echo's reply")).toContainText('say "option B"', { timeout: 30_000 });
    const hint = page.getByRole("dialog", { name: "Attention inbox" }).locator(".vh-foot");
    await expect(hint).toHaveText("Say option B. Focus the answer field to dictate your answer.");
    await expect(hint).not.toContainText("Echo");
    await hint.scrollIntoViewIfNeeded();
    await evidence(page, "step-8-card-fill-off");
    await sayAccepted(daemon, "option B", live);
    await expect(heading(page, "Make it yours")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("dialog", { name: "Attention inbox" })).toBeHidden();
    await expect(page.getByRole("listitem", { name: /Answer a question: passed/ })).toBeVisible();
  } finally {
    listener.stop();
  }
});

test("a typed question opens in the inbox, an answer submitted there passes the step, and the page goes on", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  await resumeAt(page, "question");
  await openFromPalette(page);
  await expect(heading(page, "Answer a question")).toBeVisible();
  await practiceReady(page, daemon);
  await page.getByRole("button", { name: "Type instead" }).click();
  const line = page.getByRole("textbox", { name: "Type a line" });
  await line.fill("Echo, ask me a question");
  await page.getByRole("button", { name: "Send line" }).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toBeVisible({ timeout: 30_000 });
  await expect(inbox).toContainText('say "option B"');
  await inbox.getByRole("radio", { name: /Blue/ }).check();
  await inbox.getByRole("button", { name: "Submit" }).click();
  await expect(heading(page, "Make it yours")).toBeVisible({ timeout: 30_000 });
  await expect(inbox).toBeHidden();
  await expect(page.getByRole("listitem", { name: /Answer a question: passed/ })).toBeVisible();
});

test("a resident named Echo never answers to it: practice still takes Echo and Nova, and only the practice agent is Echo on the roster", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  // A resident's profile name is its own, but a practice call sign is never listed for it.
  const created = await fetch(`${daemon.baseURL}/api/residents/profiles`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ settings: { identity: { name: "Echo", description: "Watches the release" }, persona: { personaId: "builtin:code-risk-reviewer" } } }),
  });
  expect(created.ok, await created.clone().text()).toBe(true);
  await openFromPalette(page);
  await expect.poll(async () => (await practiceTasks(daemon)).map((task) => task.callSign).sort(), { timeout: 30_000 }).toEqual(["Echo", "Nova"]);
  await practiceReady(page, daemon);
  const { state } = await (await fetch(`${daemon.baseURL}/api/voice/mute`)).json() as { state: { roster: { name: string; kind: string }[] } };
  expect(state.roster.filter((row) => row.name === "Echo").map((row) => row.kind)).toEqual(["session"]);
  await expect(page.getByRole("list", { name: "What to say" })).toContainText("Echo, hello");
  await evidence(page, "9-echo-not-the-residents");
  await page.getByRole("button", { name: "Exit practice" }).click();
  await expect.poll(async () => (await practiceTasks(daemon)).every((task) => ["done", "cancelled"].includes(task.status)),
    { timeout: 30_000 }).toBe(true);
});

test("an agent that kept Echo from before is named on the practice page, practice still takes Echo, and New call sign renames it only when pressed", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  const created = await fetch(`${daemon.baseURL}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repoRoot: daemon.repo, intent: "Named before the reservation", title: "Old Echo", kind: "ship", workflowId: null, backlog: true, callSign: "Marlowe" }),
  });
  expect(created.ok, await created.clone().text()).toBe(true);
  const task = await created.json() as Task;
  await daemon.shutdown();
  // The row a build from before the reservation could have written.
  withDaemonDb(daemon, (db) => { db.prepare("UPDATE tasks SET call_sign = 'Echo' WHERE id = ?").run(task.id); });
  await daemon.restart();
  expect(await sendHello(daemon, live)).toBe(200);
  await page.reload();
  await expectDashboardReady(page);
  const callSignOf = async () => ((await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[]).find((t) => t.id === task.id)?.callSign;

  await openFromPalette(page);
  await expect.poll(async () => (await practiceTasks(daemon)).map((entry) => entry.callSign).sort(), { timeout: 30_000 }).toEqual(["Echo", "Nova"]);
  await practiceReady(page, daemon);
  const { state } = await (await fetch(`${daemon.baseURL}/api/voice/mute`)).json() as { state: { roster: { name: string; taskId?: string }[] } };
  const practiceIds = (await practiceTasks(daemon)).map((entry) => entry.id);
  expect(state.roster.filter((row) => row.name === "Echo").map((row) => practiceIds.includes(row.taskId ?? ""))).toEqual([true]);
  expect(await callSignOf(), "starting practice renamed nothing").toBe("Echo");

  const notice = page.getByRole("region", { name: "Agents holding a practice name" });
  await expect(notice).toContainText("“Old Echo” was named Echo before Echo was kept for voice practice. It keeps working, but it does not answer to Echo until you give it a new call sign.");
  await evidence(page, "10-old-echo-explained");
  await notice.getByRole("button", { name: "New call sign for “Old Echo”" }).click();
  await expect(notice.getByRole("status")).toContainText(/^“Old Echo” now answers to \w+\.$/);
  const renamed = await callSignOf();
  expect(["Echo", "Nova", undefined]).not.toContain(renamed);
  await expect(notice.getByRole("status")).toHaveText(`“Old Echo” now answers to ${renamed}.`);
  await evidence(page, "11-old-echo-renamed");
  await page.getByRole("button", { name: "Exit practice" }).click();
  await expect.poll(async () => (await practiceTasks(daemon)).every((entry) => ["done", "cancelled"].includes(entry.status)),
    { timeout: 30_000 }).toBe(true);
});

/** Start the page at `step` by saving every earlier step as passed, as a returning operator would have. */
async function resumeAt(page: Page, step: string): Promise<void> {
  const steps = ["address", "cancel", "focus", "reply", "resend", "heard", "separator", "question", "settings"];
  const passed = steps.slice(0, steps.indexOf(step));
  await page.evaluate((progress) => localStorage.setItem("mission-control.voice-practice.progress", progress),
    JSON.stringify({ passed, skipped: [], finished: false }));
}

test("Push-to-talk shows its mode and key first, splits cancel into two presses, flags the separator step, and a Finish that cannot close the agents says so", async ({ dashboard: page, daemon }) => {
  // Push-to-talk with a listener and its shortcut: voice can hear.
  const pushToTalk = await holdToTalk(page, daemon);
  try {
    await test.step("the first step says Push-to-talk is on, with its key and the row that records it", async () => {
      await openFromPalette(page);
      await expect(heading(page, "Say the name first")).toBeVisible();
      await practiceReady(page, daemon);
      const listen = page.getByRole("region", { name: "How voice listens" });
      await expect(listen.getByRole("status")).toContainText("You are in Push-to-talk. Hold");
      await expect(listen.getByRole("combobox", { name: "Listening mode" })).toHaveValue("push-to-talk");
      await expect(listen.getByText("Push-to-talk hotkey")).toBeVisible();
      await evidence(page, "step-1-address-push-to-talk");
    });

    await test.step("the cancel step makes the two phrases two separate presses", async () => {
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await expect(heading(page, "Cancel before it sends")).toBeVisible();
      await expect(page.getByRole("note")).toContainText("In Push-to-talk these are separate inputs");
      const steps = page.getByRole("list", { name: "What to say" }).getByRole("listitem");
      await expect(steps).toHaveText([/^Hold .+ and say\s*Echo, test$/, /^Release(?! it)\s*\S+$/, /^Press .+ again and say\s*cancel$/, /^Release it\s*before the card sends$/]);
      // The words to say are quoted and the actions are not: the copy marks each line's kind.
      await expect(steps.locator("q")).toHaveText(["Echo, test", "cancel"]);
      // The Always-on lines for this step are not shown in Push-to-talk.
      await expect(steps).toHaveCount(4);
      await evidence(page, "step-2-cancel-push-to-talk");
    });

    await test.step("the separator step says loudly that Push-to-talk is on, and Next skips it", async () => {
      await resumeAt(page, "separator");
      await page.reload();
      await expect(heading(page, "Two messages in one breath")).toBeVisible();
      await practiceReady(page, daemon);
      const note = page.getByRole("note");
      await expect(note.locator("strong")).toHaveText("You are in Push-to-talk, where bagel is an ordinary word.");
      // Bold, and in the skin's attention colour rather than the muted note colour.
      expect(await note.locator("strong").evaluate((element) => Number(getComputedStyle(element).fontWeight))).toBeGreaterThanOrEqual(700);
      const [color, attention] = await note.locator("strong").evaluate((element) => {
        const probe = document.createElement("span");
        probe.style.color = "var(--attention)";
        element.append(probe);
        const read = [getComputedStyle(element).color, getComputedStyle(probe).color];
        probe.remove();
        return read;
      });
      expect(color).toBe(attention);
      await expect(page.getByText(/cannot hear you right now/)).toBeHidden();
      await evidence(page, "step-7-separator-push-to-talk");
      // Readable in every skin, light and dark: bold 14px text needs 4.5:1 against the note's own fill.
      for (const skin of SKINS) {
        expect((await page.request.put(`${daemon.baseURL}/api/ui/config`, { data: { skin } })).ok()).toBe(true);
        if (skin === "default") await expect(page.locator("html")).not.toHaveAttribute("data-skin", /./);
        else await expect(page.locator("html")).toHaveAttribute("data-skin", skin);
        for (const [what, probe] of [["headline", note.locator("strong")], ["rest of the note", note]] as const) {
          const ratio = await textContrast(probe);
          expect(ratio, `${what} in ${skin} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
        }
        if (skin === "daylight") await evidence(page, "contrast-step-7-daylight");
      }
      expect((await page.request.put(`${daemon.baseURL}/api/ui/config`, { data: { skin: "default" } })).ok()).toBe(true);
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await expect(heading(page, "Answer a question")).toBeVisible();
      await expect(page.getByRole("listitem", { name: /Two messages in one breath: skipped/ })).toBeVisible();
    });

    await test.step("a failed Finish cleanup stays retryable after returning from Voice settings", async () => {
      await resumeAt(page, "settings");
      await page.reload();
      await expect(heading(page, "Make it yours")).toBeVisible();
      await practiceReady(page, daemon);
      const starts = trackPracticeStarts(page);
      const stop = `**/api/tours/voice-practice/stop`;
      await page.route(stop, (route) => route.fulfill({ status: 500, contentType: "application/json",
        body: JSON.stringify({ ok: false, closed: 0, failed: [], error: "Could not close Echo." }) }));
      const firstStop = page.waitForRequest(stop);
      await page.getByRole("button", { name: "Finish", exact: true }).click();
      const target = (await firstStop).postDataJSON();
      expect(target.runId).toBeTruthy();
      expect(target.taskIds).toHaveLength(2);
      await expect(heading(page, "You finished voice practice")).toBeVisible();
      await expect(page.getByRole("alert")).toContainText("The practice agents could not all be closed: Could not close Echo.");
      await expect(page.getByText("The practice agents are closed.")).toBeHidden();
      await evidence(page, "6-finish-cleanup-failed");
      await page.getByRole("button", { name: "Voice settings" }).click();
      await expect(page.getByRole("combobox", { name: "Listening mode" })).toBeVisible();
      await page.reload();
      await page.getByRole("button", { name: "Return to voice practice" }).click();
      await expect(heading(page, "You finished voice practice")).toBeVisible();
      await expect(page.getByRole("alert")).toContainText("Could not close Echo.");
      await expect(page.getByText("The practice agents are closed.")).toHaveCount(0);
      expect(starts()).toBe(0);
      await evidence(page, "cleanup-failed-return");
      await page.unroute(stop);
      const retry = page.waitForRequest(stop);
      await page.getByRole("button", { name: "Close them again" }).click();
      expect((await retry).postDataJSON()).toEqual(target);
      await expect(page.getByRole("status").filter({ hasText: "The practice agents are closed." })).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("button", { name: "Close them again" })).toBeHidden();
      expect(starts()).toBe(0);
      await evidence(page, "cleanup-retried");
      await expect.poll(async () => (await practiceTasks(daemon)).every((task) => ["done", "cancelled"].includes(task.status)),
        { timeout: 30_000 }).toBe(true);
    });
  } finally {
    pushToTalk.stop();
  }
});

test("a Settings reload during pending Finish cleanup keeps a scoped retry without restarting practice", async ({ dashboard: page, daemon }) => {
  const starts = trackPracticeStarts(page);
  await resumeAt(page, "settings");
  await openFromPalette(page);
  await practiceReady(page, daemon);
  const stop = "**/api/tours/voice-practice/stop";
  // Leave only the first stop unanswered until the reload cancels it.
  await page.route(stop, () => { /* Pending until reload. */ }, { times: 1 });
  const stopping = page.waitForRequest(stop);
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  const target = (await stopping).postDataJSON();
  expect(target.runId).toBeTruthy();
  expect([...target.taskIds].sort()).toEqual((await practiceTasks(daemon)).map(task => task.id).sort());
  await expect(page.getByText("Closing the practice agents…")).toBeVisible();
  await page.getByRole("button", { name: "Voice settings" }).click();
  await expect(page.getByRole("combobox", { name: "Listening mode" })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Return to voice practice" }).click();
  await expect(heading(page, "You finished voice practice")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText("Closing the practice agents could not be confirmed.");
  await expect(page.getByText("The practice agents are closed.")).toHaveCount(0);
  const close = page.getByRole("button", { name: "Close them again" });
  await expect(close).toBeEnabled();
  expect(starts()).toBe(1);
  await evidence(page, "cleanup-interrupted");
  const retry = page.waitForRequest(stop);
  await close.click();
  expect((await retry).postDataJSON()).toEqual(target);
  await expect(page.getByText("The practice agents are closed.")).toBeVisible({ timeout: 30_000 });
  await expect(close).toHaveCount(0);
  expect(starts()).toBe(1);
});

test("a page that closes while its start is under way still closes the agents that start launched", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  let runId: string | undefined;
  let launched!: () => void;
  const started = new Promise<void>((resolve) => { launched = resolve; });
  let leave!: () => void;
  const left = new Promise<void>((resolve) => { leave = resolve; });
  // The daemon launches the agents, but the page is gone before it reads which ones.
  await page.route("**/api/tours/voice-practice/start", async (route) => {
    runId = (route.request().postDataJSON() as { runId?: string }).runId;
    const response = await route.fetch();
    launched();
    await left;
    await route.fulfill({ response }).catch(() => {});
  });
  await openFromPalette(page);
  await started;
  expect(runId).toEqual(expect.any(String));
  const open = async () => (await practiceTasks(daemon)).filter((task) => !["done", "cancelled"].includes(task.status));
  expect((await open()).map((task) => task.callSign).sort()).toEqual(["Echo", "Nova"]);
  await page.goto("about:blank");
  leave();
  await expect.poll(async () => (await open()).length, { timeout: 30_000 }).toBe(0);
});

test("a start whose answer never arrives still closes the agents it launched, and Exit stops the run", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  const stops: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/tours/voice-practice/stop")) stops.push(request.postDataJSON());
  });
  let launched!: () => void;
  const started = new Promise<void>((resolve) => { launched = resolve; });
  // The daemon launches the agents, then the answer is lost on its way to the page.
  await page.route("**/api/tours/voice-practice/start", async (route) => {
    await route.fetch();
    launched();
    await route.abort("connectionreset");
  });
  await openFromPalette(page);
  await started;
  await expect(page.getByRole("alert")).toBeVisible();
  const open = async () => (await practiceTasks(daemon)).filter((task) => !["done", "cancelled"].includes(task.status));
  await expect.poll(async () => (await open()).length, { timeout: 30_000 }).toBe(0);
  await page.getByRole("button", { name: "Exit practice", exact: true }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/fleet");
  // Both stops name the run, never a sweep of every practice agent.
  await expect.poll(() => stops.length).toBe(2);
  for (const body of stops) expect(body).toEqual({ runId: expect.any(String) });
});

test("the separator step shows the word Settings > Voice has, and follows a change made in another window", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  await resumeAt(page, "separator");
  await openFromPalette(page);
  await expect(heading(page, "Two messages in one breath")).toBeVisible();
  const say = page.getByRole("list", { name: "What to say" });
  await expect(say).toContainText("Echo, one, bagel, Echo, two");
  await expect(page.getByText(/^Reading your separator word/)).toBeHidden();
  // Another window changes the word: the page follows it without a reload.
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { separatorWord: "waffle" } })).ok()).toBe(true);
  await expect(say).toContainText("Echo, one, waffle, Echo, two", { timeout: 15_000 });
  await evidence(page, "7-separator-follows-settings");
});

test.describe("with a practice player that is not built", () => {
  test.use({ daemonEnv: async ({ models }, provide) => {
    await provide({ ...models.env, MISSION_VOICE_PRACTICE_AGENT: "/nonexistent/voice-practice-agent.mjs" });
  } });

  test("a launch that fails after start answered says why instead of waiting, and closes the run", async ({ dashboard: page, daemon }) => {
    await setupCards(page, daemon, 1);
    await openFromPalette(page);
    await expect(page.getByRole("alert")).toContainText(/(Echo|Nova) could not start: .*not built/, { timeout: 60_000 });
    await expect(page.getByText(/^Waiting for Echo to join the fleet/)).toBeHidden();
    const open = async () => (await practiceTasks(daemon)).filter((task) => !["done", "cancelled"].includes(task.status));
    await expect.poll(async () => (await open()).length, { timeout: 30_000 }).toBe(0);
    await evidence(page, "8-launch-failed");
  });
});

unconfigured("the login picker advertises voice practice to a profile that predates it, and Start opens the page", async ({ page, daemon }) => {
  await enableVoice(daemon);
  // A record an older build wrote: it saw the residents announcement and opted out of the picker.
  // Written to the database, as that build left it: through the API, a list that names tours is
  // added to the stored one, which a fresh profile already fills with every tour.
  withDaemonDb(daemon, (db) => {
    db.prepare(
      `INSERT INTO app_config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ).run("ui", JSON.stringify({ showToursOnStartup: false, namePromptSeen: true, announcedTours: ["residents"] }));
  });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  const picker = page.getByRole("dialog", { name: "Explore Mission Control" });
  await expect(picker).toBeVisible();
  await expectContentClearsBorder(picker);
  await expect(picker).toContainText("New tour: Practice voice.");
  const row = picker.getByRole("radio", { name: "Practice voice", exact: true });
  await expect(row).toBeChecked();
  await expect(picker.getByText("9 steps", { exact: true })).toBeVisible();
  await evidence(page, "6-login-picker-announcement");
  await expect.poll(async () => {
    const { config } = await (await fetch(`${daemon.baseURL}/api/ui/config`)).json() as { config: { announcedTours: string[] } };
    return config.announcedTours;
  }).toEqual(["residents", "voice-practice"]);
  await picker.getByRole("button", { name: "Start this tour" }).click();
  await expect(picker).toBeHidden();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/voice/practice");
  await expect(heading(page, "Get ready for voice")).toBeVisible();
  await page.getByRole("button", { name: "Open Voice setup" }).click();
  await expect(page.getByRole("button", { name: "Return to voice practice" })).toBeInViewport();
  await expect(picker).toBeHidden();
  await page.getByRole("button", { name: "Return to voice practice" }).click();
  await expect(heading(page, "Get ready for voice")).toBeVisible();
  expect(await practiceTasks(daemon)).toEqual([]);
  // A live switch off leaves a way to turn Voice back on.
  await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "flag", id: "voice", enabled: false }),
  });
  await expect(page.getByRole("heading", { name: "Voice addressing is off" })).toBeVisible();
});

test("in Push-to-talk, a resend said while the message to stopped Nova still counts down carries its words to Echo", async ({ dashboard: page, daemon }) => {
  // holdToTalk keeps the 30-second Cancel window, so "send that to Echo" is said while the card
  // for Nova, who is stopped and can never receive it, is still counting down.
  const pushToTalk = await holdToTalk(page, daemon);
  try {
    await resumeAt(page, "resend");
    await openFromPalette(page);
    await expect(heading(page, "Rescue a lost message")).toBeVisible();
    await practiceReady(page, daemon);
    await pushToTalk.hold("Nova, check the build");
    const novaCard = page.getByRole("status").filter({ hasText: "check the build" }).filter({ has: page.getByRole("button", { name: "Cancel" }) });
    await expect(novaCard).toBeVisible();
    await pushToTalk.hold("send that to Echo");
    const resend = page.getByRole("status").filter({ hasText: "Resend to Echo" });
    await expect(resend).toContainText("check the build");
    await expect(resend).toContainText(/first for Nova, who isn't running/u);
    await expect(page.getByRole("status").filter({ hasText: "Still on its way" })).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: /Nova has finished/u })).toBeVisible();
    await evidence(page, "7-push-to-talk-resend-during-countdown");
    await resend.getByRole("button", { name: "Send now" }).click();
    await expect(done(page)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByLabel("Echo's reply")).toContainText(/I heard: "check the build/i, { timeout: 30_000 });
    await evidence(page, "8-push-to-talk-resend-passed");
  } finally {
    pushToTalk.stop();
  }
});

unconfigured("the palette shows saved preferences and links to each Voice setting without starting practice", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", {
    data: { listeningMode: "push-to-talk", speech: { playback: false } },
  })).ok()).toBe(true);
  const writes: string[] = [];
  page.on("request", request => {
    if (request.method() === "PUT" && request.url().endsWith("/api/voice/config")) writes.push(request.url());
  });
  await openFromPalette(page);
  await expect(heading(page, "Get ready for voice")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Optional preferences" })).toBeVisible();
  const mode = page.getByRole("button", { name: /Listening mode · Push-to-talk/ });
  const replies = page.getByRole("button", { name: /Speak replies aloud · Off/ });
  await expect(mode).toBeVisible();
  await expect(replies).toBeVisible();
  await evidence(page, "saved-preferences");
  await replies.click();
  const playback = page.getByRole("checkbox", { name: "Speak replies aloud" });
  await expect(playback).toBeVisible();
  await expect(playback).not.toBeChecked();
  await daemon.shutdown();
  await expect(page.getByRole("button", { name: /Keep awake - Mission Control is reconnecting/ })).toBeVisible();
  await daemon.restart();
  await expectDashboardReady(page);
  await expect(playback).not.toBeChecked();
  const resume = page.getByRole("button", { name: "Return to voice practice" });
  await resume.click();
  await mode.click();
  await expect(page.getByRole("combobox", { name: "Listening mode" })).toHaveValue("push-to-talk");
  await resume.click();
  await expect(replies).toBeVisible();
  expect(writes).toEqual([]);
  expect(await practiceTasks(daemon)).toEqual([]);
});

test("leaving Voice settings for Fleet clears the pending return without restarting practice", async ({ dashboard: page, daemon }) => {
  const starts = trackPracticeStarts(page);
  await openFromPalette(page);
  await practiceReady(page, daemon);
  expect(starts()).toBe(1);
  await page.getByRole("button", { name: "Voice settings" }).click();
  const resume = page.getByRole("button", { name: "Return to voice practice" });
  await expect(resume).toBeVisible();
  await page.getByRole("navigation", { name: "Pages" }).getByRole("button", { name: "Fleet" }).click();
  await expect(page).toHaveURL(/#\/fleet$/);
  await page.getByRole("button", { name: /^Settings(?: - |$)/ }).click();
  await page.getByRole("tablist", { name: "Settings categories" }).getByRole("tab", { name: "Voice" }).click();
  await expect(page.getByRole("combobox", { name: "Listening mode" })).toBeVisible();
  await expect(resume).toHaveCount(0);
  await expect.poll(async () => (await practiceTasks(daemon)).filter(task => !["done", "cancelled"].includes(task.status)),
    { timeout: 30_000 }).toEqual([]);
  expect(starts()).toBe(1);
  await evidence(page, "settings-after-fleet");
});

test("Voice settings returns to a revisited step after reload and preserves the operator’s choices", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 3);
  await resumeAt(page, "focus");
  await openFromPalette(page);
  await practiceReady(page, daemon);
  await page.getByRole("button", { name: /^Back$/ }).click();
  await expect(heading(page, "Cancel before it sends")).toBeVisible();
  await page.getByRole("button", { name: "Voice settings" }).click();
  const cancel = page.getByRole("combobox", { name: "Cancel window" });
  await expect(cancel).toHaveValue("3");
  const saved = page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith("/api/voice/config") && response.ok());
  await cancel.selectOption("off");
  await saved;
  await page.reload();
  await expect(cancel).toHaveValue("off");
  const resume = page.getByRole("button", { name: "Return to voice practice" });
  await expect(resume).toBeInViewport();
  await evidence(page, "preferences-return");
  await resume.click();
  await expect(heading(page, "Cancel before it sends")).toBeVisible();
  await expect(page.getByText(/The cancel window is off/)).toBeVisible();
  await expect(page.getByRole("listitem", { name: /Cancel before it sends: passed/ })).toBeVisible();
  await evidence(page, "preferences-resumed");
  await page.getByRole("button", { name: "Exit practice" }).click();
  await expect(page).toHaveURL(/#\/fleet$/);
  await page.goto(daemon.baseURL + "/#/settings/voice");
  await expect(cancel).toHaveValue("off");
  await expect(resume).toHaveCount(0);
});
