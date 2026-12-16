import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import { enableVoice, say, sayAccepted } from "../fixtures/voice.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { heardCellName, openNamesAndRoutingSection, openVoiceTab } from "../fixtures/voice-settings.ts";
import type { HeardLogPage } from "../../src/shared/voice-heard-log.ts";

// The heard log under Settings > Voice > Recently heard: on by default, kept across a daemon
// restart, read back with Show older by a cursor over the log alone with every row the live list
// shows hidden by id, kept current while open, turned off while it still holds saved rows, and
// cleared with Clear log here or from another window.

const DROPPED = ["Hey sidekick, let's dispatch the fix", "Yeah. Sidekick, I'm having issues", "Mm."];
// More than the log holds, so nothing can lean on comparing the two counts.
const MEMORY_ONLY = ["Spoken while the log is off", "Okay then", "Right, again", "One more for memory"];

/** Screenshots for the pull request, only with MC_E2E_EVIDENCE set. Never committed. */
function evidence(page: Page) {
  let shots: string | undefined;
  if (process.env.MC_E2E_EVIDENCE) {
    const root = artifactsDir("voice-heard-log");
    mkdirSync(root, { recursive: true });
    shots = mkdtempSync(join(root, "run-"));
  }
  return async (target: Locator, name: string) => {
    if (!shots) return;
    await page.mouse.move(1, 1);
    await expect(page.locator(".tooltip")).toHaveCount(0);
    await target.screenshot({ path: join(shots, name) });
  };
}

/** The "Heard" cell of each older row, top to bottom. */
// The words of each row's Heard cell, without the Fix a word button custom words (on by default) adds.
const heardIn = async (rows: Locator) => (await rows.locator("tr:not(.rh-older-head) td:nth-child(2)").allTextContents())
  .map(text => text.replace(/Fix a word$/u, ""));

test("the heard log keeps what voice heard across a restart, shows it with Show older, turns off and clears", async ({ dashboard: page, daemon }) => {
  const shoot = evidence(page);
  const readLog = async () => ((await (await page.request.get(daemon.baseURL + "/api/voice/heard?limit=50")).json()) as { log: HeardLogPage }).log;
  await enableVoice(daemon);
  for (const phrase of DROPPED) expect(await (await say(daemon, phrase)).json()).toEqual({ accepted: true });

  await openVoiceTab(page, "Recently heard", daemon.baseURL);
  const settings = page.getByRole("group", { name: "Heard log" });
  const keep = settings.getByRole("checkbox", { name: "Keep a log of what voice heard" });
  await expect(keep).toBeChecked();
  await expect(settings).toContainText("Keeps the text of what voice heard on this Mac for 7 days, never audio, to improve routing.");
  await expect(settings.getByRole("button", { name: "Clear log" })).toBeEnabled();
  const history = page.getByRole("region", { name: "Recently heard" });
  await expect(history).toContainText("3 recent · 3 in the heard log");
  await expect(history).toContainText("Text is saved on this Mac for 7 days. Audio is never stored.");
  const stored = await readLog();
  // The built-in Sidekick resident is on the roster: the log names it at the second word.
  expect(stored.entries.map(row => [row.text, row.mode, row.outcome, row.closest?.name ?? null, row.closest?.position ?? null])).toEqual([
    ["Mm.", "always-on", "ignored", null, null],
    ["Yeah. Sidekick, I'm having issues", "always-on", "ignored", "Sidekick", 2],
    ["Hey sidekick, let's dispatch the fix", "always-on", "ignored", "Sidekick", 2],
  ]);
  await shoot(page.locator(".voice-settings"), "settings-voice-heard-log.png");

  await test.step("a restart empties Recently heard and the log still holds what was said", async () => {
    await daemon.shutdown();
    await daemon.restart();
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    await expect(history).toContainText("0 recent · 3 in the heard log");
    await expect(history).toContainText("Nothing heard since Mission Control started.");
    await expect(history.getByRole("button", { name: "Show older" })).toBeVisible();
  });

  await test.step("with the log off and saved rows, new speech stays in memory and Show older still reads the saved text", async () => {
    await keep.uncheck();
    await expect.poll(async () => (await readLog()).enabled).toBe(false);
    await expect(history).toContainText("New speech stays in memory only. Saved text stays on this Mac for up to 7 days. Audio is never stored.");
    for (const phrase of MEMORY_ONLY) await sayAccepted(daemon, phrase);
    for (const phrase of MEMORY_ONLY) await expect(history.getByRole("cell", { name: heardCellName(phrase) })).toBeVisible();
    await expect(history).toContainText("4 recent · 3 in the heard log");
    expect((await readLog()).entries.map(row => row.text)).toEqual([...DROPPED].reverse());
    const showOlder = history.getByRole("button", { name: "Show older" });
    await expect(showOlder).toBeVisible();
    await shoot(history, "recently-heard-show-older.png");
    await showOlder.click();
    const older = history.getByRole("rowgroup", { name: "Older, from the heard log" });
    await expect.poll(() => heardIn(older)).toEqual([...DROPPED].reverse());
    await expect(older.getByRole("cell", { name: "Not routed" })).toHaveCount(3);
    // The page said no more remain.
    await expect(showOlder).toHaveCount(0);
    await shoot(history, "recently-heard-older-rows.png");
  });

  await test.step("Clear log deletes the stored text and the older rows it showed", async () => {
    const deletion = page.waitForResponse(response => response.url() === daemon.baseURL + "/api/voice/heard/log" && response.request().method() === "DELETE");
    await settings.getByRole("button", { name: "Clear log" }).click();
    expect((await deletion).status()).toBe(204);
    await expect(history.getByRole("rowgroup", { name: "Older, from the heard log" })).toHaveCount(0);
    for (const phrase of MEMORY_ONLY) await expect(history.getByRole("cell", { name: heardCellName(phrase) })).toBeVisible();
    await expect(history).toContainText("4 recent");
    await expect(history).not.toContainText("in the heard log");
    await expect(history.getByRole("button", { name: "Show older" })).toHaveCount(0);
    await expect(history).toContainText("Kept in memory, cleared when Mission Control quits. Audio is not stored.");
    await expect(settings.getByRole("alert")).toHaveCount(0);
    expect(await readLog()).toMatchObject({ enabled: false, stored: 0, entries: [] });
    await keep.check();
    await expect.poll(async () => (await readLog()).enabled).toBe(true);
    await expect(history).toContainText("Text is saved on this Mac for 7 days. Audio is never stored.");
  });
});

test("Show older pages the log by its cursor and hides what the live list shows: a tie, late captures and new speech while open", async ({ dashboard: page, daemon }) => {
  const shoot = evidence(page);
  await enableVoice(daemon);
  for (const phrase of DROPPED) expect(await (await say(daemon, phrase)).json()).toEqual({ accepted: true });
  const saved = ((await (await page.request.get(daemon.baseURL + "/api/voice/heard?limit=10")).json()) as { log: HeardLogPage }).log.entries;
  const savedRow = (text: string) => saved.find(row => row.text === text)!;
  await daemon.shutdown();
  await daemon.restart();
  await openVoiceTab(page, "Recently heard", daemon.baseURL);
  const history = page.getByRole("region", { name: "Recently heard" });
  await expect(history).toContainText("0 recent · 3 in the heard log");

  // Fill the live list: Recently heard keeps the newest 50.
  const later = Array.from({ length: 50 }, (_, i) => `Later phrase ${String(i + 1).padStart(2, "0")}`);
  for (const phrase of later) await sayAccepted(daemon, phrase);
  await expect(history).toContainText("50 recent · 53 in the heard log");

  // Two captures that arrive late, dated before the whole live list: memory lets them go at once
  // and the log keeps them at their own time. One ties "Mm." to the millisecond; its id sorts
  // above, so the log orders it first.
  const mm = savedRow("Mm.");
  expect(await (await say(daemon, "Tied with Mm", { id: mm.id + "-tie", capturedAt: mm.time })).json()).toEqual({ accepted: true });
  expect(await (await say(daemon, "Late capture before everything", { capturedAt: savedRow(DROPPED[0]!).time - 1000 })).json()).toEqual({ accepted: true });
  await expect(history).toContainText("50 recent · 55 in the heard log");

  const showOlder = history.getByRole("button", { name: "Show older" });
  await showOlder.click();
  const older = history.getByRole("rowgroup", { name: "Older, from the heard log" });
  const expected = ["Tied with Mm", "Mm.", "Yeah. Sidekick, I'm having issues", "Hey sidekick, let's dispatch the fix", "Late capture before everything"];
  await expect.poll(() => heardIn(older)).toEqual(expected);
  // The one page held the whole log, the live 50 hidden by id: nothing more to read.
  await expect(showOlder).toHaveCount(0);
  for (const phrase of [later[0]!, later[49]!]) await expect(history.getByRole("cell", { name: heardCellName(phrase) })).toHaveCount(1);

  await test.step("new speech while the panel is open joins the live list, and the row it pushes out moves into the older rows", async () => {
    await sayAccepted(daemon, "New while the panel is open");
    await expect(history).toContainText("50 recent · 56 in the heard log");
    await expect(history.getByRole("cell", { name: heardCellName("New while the panel is open") })).toHaveCount(1);
    await expect.poll(() => heardIn(older)).toEqual([later[0]!, ...expected]);
    await expect(history.getByRole("cell", { name: heardCellName(later[0]!) })).toHaveCount(1);
    await expect(showOlder).toHaveCount(0);
    await shoot(older, "recently-heard-older-after-new-speech.png");
  });

  await test.step("a burst that pushes more than the whole live list out while the older rows are open leaves none of it out", async () => {
    // Each heard a millisecond after the last, so the log orders them as spoken.
    const burst = Array.from({ length: 51 }, (_, i) => `Burst phrase ${String(i + 1).padStart(2, "0")}`);
    const base = Date.now();
    for (const [i, phrase] of burst.entries()) await sayAccepted(daemon, phrase, { capturedAt: base + i });
    await expect(history).toContainText("50 recent · 107 in the heard log");
    // The first of the burst entered the live list and left it: it heads the older rows.
    const all = [burst[0]!, "New while the panel is open", ...later, ...expected];
    await expect.poll(async () => (await heardIn(older)).toSorted()).toEqual(all.toSorted());
    expect((await heardIn(older))[0]).toBe(burst[0]);
    for (const phrase of burst.slice(1)) await expect(history.getByRole("cell", { name: heardCellName(phrase) })).toHaveCount(1);
    await expect(showOlder).toHaveCount(0);
    await shoot(history, "recently-heard-older-after-burst.png");
  });

  await test.step("Clear log from another window takes the older rows away here at the next poll", async () => {
    expect((await page.request.delete(daemon.baseURL + "/api/voice/heard/log")).status()).toBe(204);
    await expect(older).toHaveCount(0);
    await expect(history).toContainText("50 recent");
    await expect(history).not.toContainText("in the heard log");
    await expect(showOlder).toHaveCount(0);
    await shoot(history, "recently-heard-after-clear-elsewhere.png");
  });
});

test("until the daemon says whether it keeps a log, the footer only says that audio is never stored", async ({ dashboard: page, daemon }) => {
  const shoot = evidence(page);
  await enableVoice(daemon);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === "/api/voice/heard" && !url.search, async route => {
    if (route.request().method() === "GET") await held;
    await route.continue();
  });
  await openVoiceTab(page, "Recently heard", daemon.baseURL);
  const history = page.getByRole("region", { name: "Recently heard" });
  const footer = history.locator("footer");
  await expect(footer).toHaveText("Audio is never stored.");
  await shoot(history, "recently-heard-before-first-read.png");
  release();
  await expect(footer).toHaveText("Text is saved on this Mac for 7 days. Audio is never stored.");
});

test("a message queued behind a busy agent reads Routed among the older rows once delivered, after newer speech pushed it below them", async ({ dashboard: page, daemon }) => {
  const shoot = evidence(page);
  await enableVoice(daemon);
  // Hold Will's turn open so the message waits in the queue until the spec releases it.
  const will = await runningAgent(page, daemon, "Will");
  const held = await page.request.post(daemon.baseURL + "/api/sessions/" + encodeURIComponent(will.id) + "/send",
    { data: { text: "E2E_HOLD_TURN_UNTIL_RELEASED", submit: true, origin: "human" } });
  expect(held.ok(), await held.text()).toBe(true);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: false, seconds: 30 } } })).ok()).toBe(true);
  await openNamesAndRoutingSection(page, "Addressable names", daemon.baseURL);
  await expect(page.getByRole("table", { name: "Agents that answer to a spoken name" }).getByRole("row").filter({ hasText: "Will" }))
    .toContainText("Running");
  await openVoiceTab(page, "Recently heard");
  const history = page.getByRole("region", { name: "Recently heard" });
  const phrase = "Will, check the queued build";
  expect(await (await say(daemon, phrase)).json()).toEqual({ accepted: true });
  const queued = history.getByRole("row").filter({ has: page.getByRole("cell", { name: heardCellName(phrase) }) });
  await expect(queued.getByRole("cell", { name: "Queued", exact: true })).toBeVisible();
  await history.getByRole("button", { name: "Show older" }).click();
  await expect(history.getByRole("button", { name: "Show older" })).toHaveCount(0);

  // 51 more phrases push the queued one out of the live list, and they join the older rows above it,
  // so the read from the live list upward no longer reaches it.
  const base = Date.now();
  const burst = Array.from({ length: 51 }, (_, i) => `Pushing phrase ${String(i + 1).padStart(2, "0")}`);
  for (const [i, text] of burst.entries()) await sayAccepted(daemon, text, { capturedAt: base + i });
  const older = history.getByRole("rowgroup", { name: "Older, from the heard log" });
  await expect.poll(() => heardIn(older)).toEqual([burst[0]!, phrase]);
  const settling = older.getByRole("row").filter({ has: page.getByRole("cell", { name: heardCellName(phrase) }) });
  await expect(settling.getByRole("cell", { name: "Queued", exact: true })).toBeVisible();

  writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");
  await expect(settling.getByRole("cell", { name: "Routed to Will", exact: true })).toBeVisible();
  await shoot(older, "recently-heard-older-settled.png");
});
