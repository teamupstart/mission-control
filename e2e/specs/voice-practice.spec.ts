import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Task } from "../../src/shared/types.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";
import { expectDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { holdToTalk, setupCards } from "../fixtures/voice-cards.ts";
import { beListener, enableVoice, sayAccepted, startSpeech } from "../fixtures/voice.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

// Voice practice (docs/voice.md, "Voice practice"): a page of its own at #/voice/practice where the
// operator says one thing at a time to Echo, a scripted practice agent that runs no model, and
// each step passes when the daemon's own router shows it done. Speech here is the fixture
// listener posting text, exactly as the native listener posts a final capture.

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
  const listener = await beListener(daemon);
  try {
    await test.step("the palette opens the practice page, which launches Echo and Nova", async () => {
      await openFromPalette(page);
      await expect(heading(page, "Say the name first")).toBeVisible();
      await expect(page.getByText("Practice voice · step 1 of 9")).toBeVisible();
      await practiceReady(page, daemon);
      await expect.poll(async () => (await practiceTasks(daemon)).map((task) => task.callSign).sort()).toEqual(["Echo", "Nova"]);
      await expect(page.getByRole("list", { name: "What to say" })).toContainText("Echo, hello");
    });

    await test.step("address Echo by name", async () => {
      await sayAccepted(daemon, "Echo, hello");
      await expect(page.getByLabel("Echo's reply")).toContainText(/I heard: "hello/i, { timeout: 30_000 });
      await expect(done(page)).toBeVisible({ timeout: 30_000 });
      await evidence(page, "1-address-passed");
      await next(page, "Cancel before it sends");
    });

    await test.step("cancel during the countdown", async () => {
      await sayAccepted(daemon, "Echo, test");
      await sayAccepted(daemon, "cancel");
      await next(page, "Focus, then dictate");
    });

    await test.step("focus Echo keeps the page and puts the caret in its box, then dictate a draft", async () => {
      const box = page.getByRole("textbox", { name: "Message to Echo" });
      const reported = page.waitForResponse((response) => response.ok() && response.url().endsWith("/api/voice/open-cards")
        && Boolean(response.request().postDataJSON().dictationTarget));
      await sayAccepted(daemon, "focus Echo");
      await expect(box).toBeFocused();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/voice/practice");
      await reported;
      const speech = await startSpeech(daemon);
      for (const preview of ["Ship", "Ship the fix"]) expect((await (await speech.preview(preview)).json()).accepted).toBe(true);
      expect((await (await speech.finish("Ship the fix.")).json()).accepted).toBe(true);
      await expect(box).toHaveValue(/^Ship the fix\.?$/);
      await box.press("Enter");
      await next(page, "Hear the answer");
    });

    await test.step("hear the reply: Echo's answer is shown", async () => {
      await sayAccepted(daemon, "Echo, what time is it on the moon? Answer aloud.");
      await expect(page.getByLabel("Echo's reply")).toContainText("forty-two", { timeout: 30_000 });
      await next(page, "Rescue a lost message");
    });

    await test.step("resend a message Nova never received to Echo", async () => {
      await sayAccepted(daemon, "Nova, check the build");
      await expect(page.getByText("Nobody received that. Now send it on.")).toBeVisible({ timeout: 30_000 });
      await sayAccepted(daemon, "send that to Echo");
      await next(page, "See what voice heard");
    });

    await test.step("Recently heard is shown on the page", async () => {
      const heard = page.getByRole("region", { name: "Recently heard" });
      await expect(heard.getByRole("row").filter({ hasText: "Nova, check the build" })).toBeVisible();
      await expect(heard.getByRole("row").filter({ hasText: "send that to Echo" })).toBeVisible();
      await evidence(page, "2-recently-heard-step");
      await page.getByRole("button", { name: "I found it" }).click();
      await expect(heading(page, "Two messages in one breath")).toBeVisible();
    });

    await test.step("the separator word splits one capture into two messages", async () => {
      await expect(page.getByRole("list", { name: "What to say" })).toContainText("Echo, one, bagel, Echo, two");
      await sayAccepted(daemon, "Echo, one, bagel, Echo, two");
      await next(page, "Answer a question");
    });

    await test.step("answer Echo's question card by voice", async () => {
      await sayAccepted(daemon, "Echo, ask me a question");
      await expect(page.getByText("When the question card appears, answer it with the option.")).toBeVisible({ timeout: 30_000 });
      await expect.poll(async () => {
        const reviews = await (await fetch(`${daemon.baseURL}/api/reviews`)).json() as { title: string; status: string }[];
        return reviews.some((review) => review.status === "pending" && /practice button/.test(review.title));
      }, { timeout: 30_000 }).toBe(true);
      await sayAccepted(daemon, "Echo, option B");
      await expect(page.getByLabel("Echo's reply")).toContainText("Thanks, you picked Blue.", { timeout: 30_000 });
      await expect(done(page)).toBeVisible({ timeout: 30_000 });
      await evidence(page, "3-question-answered-by-voice");
      await next(page, "Make it yours");
    });

    await test.step("Finish closes the practice agents and Practise again starts over", async () => {
      await page.getByRole("button", { name: "Finish", exact: true }).click();
      await expect(heading(page, "You finished voice practice")).toBeVisible();
      await expect(page.getByText("You passed every step.")).toBeVisible();
      await evidence(page, "4-finished");
      await expect.poll(async () => (await practiceTasks(daemon)).every((task) => ["done", "cancelled"].includes(task.status)),
        { timeout: 30_000 }).toBe(true);
      await page.getByRole("button", { name: "Practise again" }).click();
      await expect(heading(page, "Say the name first")).toBeVisible();
      await practiceReady(page, daemon);
    });
  } finally {
    listener.stop();
  }
});

test("with no listener the lines are typed, routed the same way, and progress resumes after leaving", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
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

  await test.step("Exit closes the practice agents, and returning resumes at the saved step", async () => {
    await page.getByRole("button", { name: "Exit practice" }).click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/fleet");
    await expect.poll(async () => (await practiceTasks(daemon)).every((task) => ["done", "cancelled"].includes(task.status)),
      { timeout: 30_000 }).toBe(true);
    await page.goto(`${daemon.baseURL}/#/voice/practice`);
    await expect(heading(page, "Cancel before it sends")).toBeVisible();
    await expect(page.getByText("Practice voice · step 2 of 9")).toBeVisible();
    await practiceReady(page, daemon);
    await page.getByRole("button", { name: "Reset progress" }).click();
    await expect(heading(page, "Say the name first")).toBeVisible();
  });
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

test("a step this voice setup cannot do offers Skip, and a Finish that cannot close the agents says so", async ({ dashboard: page, daemon }) => {
  // Push-to-talk with a listener and its shortcut: voice can hear, so only the separator step's
  // mode makes Skip appear.
  const pushToTalk = await holdToTalk(page, daemon);
  try {
    await test.step("the separator step offers Skip in Push-to-talk, where it cannot be done", async () => {
      await resumeAt(page, "separator");
      await openFromPalette(page);
      await expect(heading(page, "Two messages in one breath")).toBeVisible();
      await practiceReady(page, daemon);
      await expect(page.getByText(/You are in Push-to-talk/)).toBeVisible();
      await expect(page.getByText(/cannot hear you right now/)).toBeHidden();
      await evidence(page, "6-separator-push-to-talk");
      await page.getByRole("button", { name: "Skip", exact: true }).click();
      await expect(heading(page, "Answer a question")).toBeVisible();
      await expect(page.getByRole("listitem", { name: /Two messages in one breath: skipped/ })).toBeVisible();
    });

    await test.step("a Finish whose cleanup fails says so and offers to close them again", async () => {
      await resumeAt(page, "settings");
      await page.reload();
      await expect(heading(page, "Make it yours")).toBeVisible();
      await practiceReady(page, daemon);
      const stop = `**/api/tours/voice-practice/stop`;
      await page.route(stop, (route) => route.fulfill({ status: 500, contentType: "application/json",
        body: JSON.stringify({ ok: false, closed: 0, failed: [], error: "Could not close Echo." }) }));
      await page.getByRole("button", { name: "Finish", exact: true }).click();
      await expect(heading(page, "You finished voice practice")).toBeVisible();
      await expect(page.getByRole("alert")).toContainText("The practice agents could not all be closed: Could not close Echo.");
      await expect(page.getByText("The practice agents are closed.")).toBeHidden();
      await evidence(page, "6-finish-cleanup-failed");
      await page.unroute(stop);
      await page.getByRole("button", { name: "Close them again" }).click();
      await expect(page.getByRole("status").filter({ hasText: "The practice agents are closed." })).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("button", { name: "Close them again" })).toBeHidden();
      await expect.poll(async () => (await practiceTasks(daemon)).every((task) => ["done", "cancelled"].includes(task.status)),
        { timeout: 30_000 }).toBe(true);
    });
  } finally {
    pushToTalk.stop();
  }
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
  test.use({ daemonEnv: { MISSION_VOICE_PRACTICE_AGENT: "/nonexistent/voice-practice-agent.mjs" } });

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

test("the login picker advertises voice practice to a profile that predates it, and Start opens the page", async ({ page, daemon }) => {
  await enableVoice(daemon);
  // A record an older build wrote: it saw the residents announcement and opted out of the picker.
  // Written to the database, as that build left it: through the API, a list that names tours is
  // added to the stored one, which a fresh profile already fills with every tour.
  withDaemonDb(daemon, (db) => {
    db.prepare(
      `INSERT INTO app_config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ).run("ui", JSON.stringify({ showToursOnStartup: false, announcedTours: ["residents"] }));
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
  await expect(heading(page, "Say the name first")).toBeVisible();
  // With voice off, the page is gone: the address falls back to the fleet.
  await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "flag", id: "voice", enabled: false }),
  });
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/fleet");
  await expectDashboardReady(page);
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
