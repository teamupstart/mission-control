import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import { focusUnknownNameNotice, parseVoiceVerbCommand } from "../../src/shared/voice-commands.ts";
import type { SpokenName } from "../../src/shared/voice-names.ts";
import type { HeardEntry } from "../../src/shared/voice-routing.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { FOCUS_AUDIO_SAID_AS, focusPlaylist, operatorFocusClips, type FocusSet, type FocusWindow } from "../fixtures/voice-focus-fixtures.ts";
import { nativeListener } from "../fixtures/voice-native-listener.ts";
import { beListener, beSpeaker, enableVoice, sayAccepted, startSpeech } from "../fixtures/voice.ts";
import { openSpokenRepliesSection, openVoiceTab } from "../fixtures/voice-settings.ts";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import {
  FOCUS_CORPUS_CASES, FOCUS_CORPUS_ROSTER, FOCUS_DEVELOPMENT_CASES, FOCUS_HOLDOUT_CASES, expectedFocusOutcome, scoreFocusCorpus, wrongAgent,
  type FocusCase, type FocusOutcome,
} from "../../test/fixtures/voice-focus-corpus.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";

// "focus Steve" ("switch to Steve", "swap to Steve"): open that agent's conversation and put the caret at the end of its message box,
// from anywhere in the dashboard, sending nothing (docs/voice.md, "Focus a session by voice").

const reply = (page: Page) => page.getByPlaceholder(/^Reply to this session/);
const detailTitle = (page: Page) => page.locator(".detail-title");

async function heard(page: Page, daemon: DaemonHandle): Promise<HeardEntry[]> {
  return (await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json()).entries;
}

/** Open a session's conversation from the rail, as the operator would. */
async function openFromRail(page: Page, session: Session) {
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: session.task!.callSign! }).first().click();
  await expect(detailTitle(page)).toContainText(session.task!.title);
}

async function focusField(page: Page, field: ReturnType<Page["getByPlaceholder"]>) {
  // Leave the field first: only a fresh focus reports the field to the daemon.
  await field.evaluate((element: HTMLElement) => element.blur());
  const reported = page.waitForResponse(response => response.ok() && response.url().endsWith("/api/voice/open-cards") &&
    Boolean(response.request().postDataJSON().dictationTarget));
  await field.focus();
  await reported;
}

/**
 * Put the caret in the fleet filter through the app's own `/` chord, cleared or holding `text`.
 * The topbar can collapse the filter to its glyph at the test viewport, so it is never clicked.
 */
async function focusFilter(page: Page, text = "") {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const reported = page.waitForResponse(response => response.ok() && response.url().endsWith("/api/voice/open-cards") &&
    Boolean(response.request().postDataJSON().dictationTarget));
  await page.keyboard.press("/");
  await reported;
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  if (text) await page.keyboard.type(text);
}

/** The user messages a session's transcript holds: a delivered turn lands here and leaves `pendingTurns`. */
async function userMessages(page: Page, daemon: DaemonHandle, session: Session): Promise<number> {
  const response = await page.request.get(daemon.baseURL + "/api/sessions/" + encodeURIComponent(session.id) + "/transcript");
  expect(response.ok()).toBe(true);
  const transcript = await response.json() as { messages?: { role: string }[] };
  return transcript.messages?.filter(message => message.role === "user").length ?? 0;
}

/** Each session's user messages now, to compare after the voice commands. */
async function messageCounts(page: Page, daemon: DaemonHandle, ...sessions: Session[]): Promise<Map<Session, number>> {
  return new Map(await Promise.all(sessions.map(async session => [session, await userMessages(page, daemon, session)] as const)));
}

/** Nothing was sent: no turn delivered or queued for any session, and voice recorded no delivery. */
async function noMessagesSent(page: Page, daemon: DaemonHandle, before: Map<Session, number>) {
  const live: Session[] = await (await page.request.get(daemon.baseURL + "/api/sessions")).json();
  for (const [session, count] of before) {
    const current = live.find(s => s.id === session.id);
    expect(current, session.task?.callSign ?? session.id).toBeDefined();
    expect(current!.pendingTurns).toEqual([]);
    expect(await userMessages(page, daemon, session)).toBe(count);
  }
  const delivered = (await heard(page, daemon)).filter(entry => ["sent", "queued", "held"].includes(entry.outcome));
  expect(delivered).toEqual([]);
}

test("with voice off, focus Steve changes nothing", async ({ dashboard: page, daemon }) => {
  // Voice addressing is on by default. This test starts from an operator who switched it off.
  await setFeatureFlag(daemon.baseURL, "voice", false);
  const response = await fetch(daemon.baseURL + "/api/voice/focus-requests/none/claim", { method: "POST" });
  expect(response.status).toBe(404);
  await expect(page.locator(".voice-card")).toHaveCount(0);
});

test("focus opens the named conversation with the caret at the end of its draft, and sends nothing", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const listener = await beListener(daemon);
  try {
    const steve = await runningAgent(page, daemon, "Steve");
    const luna = await runningAgent(page, daemon, "Luna");
    const before = await messageCounts(page, daemon, steve, luna);

    await test.step("Um, focus Steve. with no field focused", async () => {
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await sayAccepted(daemon, "Um, focus Steve.");
      await expect(detailTitle(page)).toContainText(steve.task!.title);
      await expect(reply(page)).toBeFocused();
      await expect(page.locator(".voice-card")).toHaveCount(0);
      await expect.poll(async () => (await heard(page, daemon))[0]?.detail).toBe("Focused Steve");
      const [entry] = await heard(page, daemon);
      expect(entry).toMatchObject({ rule: "focus", prefix: "Um, ", matchedName: "Steve", outcome: "control" });
    });

    await test.step("the draft is kept and the caret lands at its end", async () => {
      await openFromRail(page, luna);
      await reply(page).fill("half a thought");
      await openFromRail(page, steve);
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await sayAccepted(daemon, "We need to focus Luna.");
      await expect(detailTitle(page)).toContainText(luna.task!.title);
      await expect(reply(page)).toBeFocused();
      await expect(reply(page)).toHaveValue("half a thought");
      expect(await reply(page).evaluate((box: HTMLTextAreaElement) => [box.selectionStart, box.selectionEnd])).toEqual([14, 14]);
      await expect.poll(async () => (await heard(page, daemon))[0]?.prefix).toBe("We need to ");
    });

    await test.step("box to box: the previews and the final never reach the first draft", async () => {
      await openFromRail(page, steve);
      await reply(page).fill("");
      await focusField(page, reply(page));
      const speech = await startSpeech(daemon);
      for (const preview of ["Okay,", "Okay, focus", "Okay, focus Luna"]) {
        expect((await (await speech.preview(preview)).json()).accepted).toBe(true);
      }
      await expect(reply(page)).toHaveValue("Okay,");
      expect((await (await speech.finish("Okay, focus Luna.")).json()).accepted).toBe(true);
      await expect(detailTitle(page)).toContainText(luna.task!.title);
      await expect(reply(page)).toBeFocused();
      await expect(reply(page)).toHaveValue("half a thought");
      await openFromRail(page, steve);
      await expect(reply(page)).toHaveValue("");
    });

    await test.step("dictation after a focus lands in the draft and sends nothing", async () => {
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await sayAccepted(daemon, "focus Luna");
      await expect(reply(page)).toBeFocused();
      await sayAccepted(daemon, "and the rest of it");
      await expect(reply(page)).toHaveValue("half a thought and the rest of it");
      await captureCard(page, "focus-luna-draft");
      await noMessagesSent(page, daemon, before);
    });

    await test.step("a mention is not the command", async () => {
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await sayAccepted(daemon, "We need to focus Steve on the build.");
      await expect(detailTitle(page)).toContainText(luna.task!.title);
      await expect.poll(async () => (await heard(page, daemon))[0]?.rule).not.toBe("focus");
    });
  } finally {
    listener.stop();
  }
});

test("a focus works from another field and keeps its words; a dialog keeps the phrase", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const listener = await beListener(daemon);
  try {
    const luna = await runningAgent(page, daemon, "Luna");
    await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Stevie");

    const search = page.getByRole("textbox", { name: "Filter sessions and resident cards" });
    await test.step("from the fleet filter, which keeps what it held", async () => {
      await focusFilter(page, "Luna");
      await expect(search).toBeFocused();
      await sayAccepted(daemon, "focus Luna");
      await expect(detailTitle(page)).toContainText(luna.task!.title);
      await expect(reply(page)).toBeFocused();
      await expect(search).toHaveValue("Luna");
    });

    await test.step("a target the fleet filter hides is revealed", async () => {
      await focusFilter(page, "Steve");
      await sayAccepted(daemon, "focus Luna");
      await expect(detailTitle(page)).toContainText(luna.task!.title);
      await expect(reply(page)).toBeFocused();
      await expect(search).toHaveValue("");
    });

    await test.step("words are kept when nothing is sent: an unknown name and a name in doubt", async () => {
      await focusFilter(page);
      await sayAccepted(daemon, "focus Orion");
      await expect(search).toHaveValue("focus Orion");
      await expect(page.locator(".voice-card").filter({ hasText: "Not focused. No agent answers to “Orion”." })).toBeVisible();
      await focusFilter(page);
      await sayAccepted(daemon, "focus Steven");
      await expect(search).toHaveValue("focus Steven");
      const card = page.locator(".voice-card").filter({ hasText: "Focus which?" });
      await expect(card).toBeVisible();
      await expect(card).toContainText("Say the name again, or click a row. Nothing is sent.");
      await captureCard(card, "focus-which");
      await focusFilter(page);
    });

    await test.step("an open dialog keeps the phrase and says why", async () => {
      await page.getByRole("button", { name: "Dispatch", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
      const task = dialog.getByPlaceholder("What should this agent do?");
      await expect(task).toBeFocused();
      await focusField(page, task);
      await sayAccepted(daemon, "focus Luna");
      await expect(dialog).toBeVisible();
      await expect(task).toHaveValue("focus Luna");
      await expect(page.locator(".voice-card").filter({ hasText: "Close the open dialog, then say it again." })).toBeVisible();
      await page.keyboard.press("Escape");
    });
  } finally {
    listener.stop();
  }
});

test("switch to and swap to focus as focus does, from a field too; anything else after them is routed as before", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const listener = await beListener(daemon);
  try {
    const mango = await runningAgent(page, daemon, "Mango");
    const luna = await runningAgent(page, daemon, "Luna");
    await runningAgent(page, daemon, "Steve");
    const stevie = await runningAgent(page, daemon, "Stevie");
    const before = await messageCounts(page, daemon, mango, luna, stevie);

    await test.step("Hey, switch to Mango. with no field focused", async () => {
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await sayAccepted(daemon, "Hey, switch to Mango.");
      await expect(detailTitle(page)).toContainText(mango.task!.title);
      await expect(reply(page)).toBeFocused();
      await expect(page.locator(".voice-card")).toHaveCount(0);
      await expect.poll(async () => (await heard(page, daemon))[0]?.detail).toBe("Focused Mango");
      expect((await heard(page, daemon))[0]).toMatchObject({ rule: "focus", prefix: "Hey, ", matchedName: "Mango", outcome: "control" });
    });

    await test.step("um, swap two Luna, thank you: the to as the recognizer writes it, and closing words", async () => {
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await sayAccepted(daemon, "um, swap two Luna, thank you");
      await expect(detailTitle(page)).toContainText(luna.task!.title);
      await expect(reply(page)).toBeFocused();
      await expect.poll(async () => (await heard(page, daemon))[0]?.detail).toBe("Focused Luna");
    });

    const search = page.getByRole("textbox", { name: "Filter sessions and resident cards" });
    await test.step("from the fleet filter: the preview stops at the verb, and the phrase never reaches the field", async () => {
      await focusFilter(page);
      const speech = await startSpeech(daemon);
      for (const preview of ["Okay,", "Okay, switch", "Okay, switch to", "Okay, switch to Mango"]) {
        expect((await (await speech.preview(preview)).json()).accepted).toBe(true);
      }
      await expect(search).toHaveValue("Okay,");
      expect((await (await speech.finish("Okay, switch to Mango.")).json()).accepted).toBe(true);
      await expect(detailTitle(page)).toContainText(mango.task!.title);
      await expect(reply(page)).toBeFocused();
      await expect(search).toHaveValue("");
    });

    await test.step("switch to followed by something that is not a name is dictated, with no notice", async () => {
      await focusFilter(page);
      await sayAccepted(daemon, "switch to the main branch");
      await expect(search).toHaveValue("switch to the main branch");
      // Dictation, as before: no focus entry for it in Recently heard.
      expect((await heard(page, daemon)).filter(entry => entry.text === "switch to the main branch" && entry.rule.startsWith("focus"))).toEqual([]);
      await expect(page.locator(".voice-card").filter({ hasText: "Not focused" })).toHaveCount(0);
      await focusFilter(page);
    });

    await test.step("a name in doubt asks on Focus which?, and a spoken pick focuses it", async () => {
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await sayAccepted(daemon, "swap to Steven");
      const card = page.locator(".voice-card").filter({ hasText: "Focus which?" });
      await expect(card).toBeVisible();
      await expect(card.locator(".vc-roster")).toHaveCount(2);
      await sayAccepted(daemon, "Stevie");
      await expect(detailTitle(page)).toContainText(stevie.task!.title);
      await expect(reply(page)).toBeFocused();
      await expect(card).toBeHidden();
    });

    await test.step("Recently heard records each as a focus command and marks the name", async () => {
      await openVoiceTab(page, "Recently heard", daemon.baseURL);
      const row = page.getByRole("region", { name: "Recently heard" }).getByRole("row").filter({ hasText: "Hey, switch to Mango." });
      await expect(row).toContainText("focus command");
      await expect(row.locator("mark")).toHaveText("Mango");
      await captureCard(row, "switch-to-recently-heard");
    });
    await noMessagesSent(page, daemon, before);
  } finally {
    listener.stop();
  }
});

test("a name in doubt asks on Focus which? and a spoken pick focuses it", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const listener = await beListener(daemon);
  try {
    await runningAgent(page, daemon, "Steve");
    const stevie = await runningAgent(page, daemon, "Stevie");
    const before = await messageCounts(page, daemon, stevie);
    await page.locator("body").click({ position: { x: 1, y: 1 } });
    await sayAccepted(daemon, "focus Steven");
    const card = page.locator(".voice-card").filter({ hasText: "Focus which?" });
    await expect(card).toBeVisible();
    await expect(card.locator(".vc-roster")).toHaveCount(2);
    await sayAccepted(daemon, "Stevie");
    await expect(detailTitle(page)).toContainText(stevie.task!.title);
    await expect(reply(page)).toBeFocused();
    await expect(card).toBeHidden();
    await noMessagesSent(page, daemon, before);
  } finally {
    listener.stop();
  }
});

test("notices: an unknown name, and a session that is not running", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const listener = await beListener(daemon);
  try {
    await page.locator("body").click({ position: { x: 1, y: 1 } });
    await sayAccepted(daemon, "focus Orion");
    const notice = page.locator(".voice-card").filter({ hasText: "Not focused. No agent answers to “Orion”." });
    await expect(notice).toBeVisible();
    // The words stay on the notice, so a phrase that could not be typed back can still be copied.
    await expect(notice).toContainText("focus Orion");
    // Ambient speech with focus in it is only a Recently heard row.
    await sayAccepted(daemon, "We should focus on testing.");
    await expect.poll(async () => (await heard(page, daemon))[0]?.text).toBe("We should focus on testing.");
    await expect(page.locator(".voice-card").filter({ hasText: "testing" })).toHaveCount(0);
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const history = page.getByRole("region", { name: "Recently heard" });
    await expect(history).toContainText("focus command");
  } finally {
    listener.stop();
  }
});

test("a separated capture focuses its first part and opens the second part's card", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const listener = await beListener(daemon);
  try {
    const steve = await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Luna");
    await page.locator("body").click({ position: { x: 1, y: 1 } });
    await sayAccepted(daemon, "focus Steve bagel Luna, run the tests");
    await expect(detailTitle(page)).toContainText(steve.task!.title);
    await expect(page.getByRole("status").filter({ hasText: "To Luna" })).toContainText("run the tests");
  } finally {
    listener.stop();
  }
});

test.describe("the spoken line", () => {
test.use({ daemonEnv: fixtureSupervisorEnv });
test("a focus says who it focused, unless Say who you focused is off", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const speaker = await beSpeaker(daemon);
  try {
    await runningAgent(page, daemon, "Steve");
    await page.locator("body").click({ position: { x: 1, y: 1 } });
    const before = speaker.acceptedStarts;
    expect((await (await speaker.say("focus Steve")).json()).accepted).toBe(true);
    await expect(reply(page)).toBeFocused();
    await expect.poll(() => speaker.acceptedStarts, { timeout: 20_000 }).toBe(before + 1);
    await expect.poll(() => speaker.playing).toBe(false);

    expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { focusSpoken: false } })).ok()).toBe(true);
    await page.locator("body").click({ position: { x: 1, y: 1 } });
    expect((await (await speaker.say("focus Steve")).json()).accepted).toBe(true);
    await expect.poll(async () => (await heard(page, daemon)).filter(entry => entry.detail === "Focused Steve").length).toBe(2);
    await page.waitForTimeout(1500);
    expect(speaker.acceptedStarts).toBe(before + 1);
  } finally {
    await speaker.exit();
  }
});
});

test("both focus settings appear in Settings > Voice and are found by settings search", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await openVoiceTab(page, "Names & routing", daemon.baseURL);
  const forward = page.getByRole("checkbox", { name: "Bring Mission Control forward" });
  await expect(forward).not.toBeChecked();
  await expect(page.locator('[data-anchor="voice/focus-bring-forward"]')).toContainText("Off: the conversation is prepared and a notice says to switch.");
  await expect(page.locator('[data-anchor="voice/focus-bring-forward"]')).toContainText("When you say “focus”, “switch to” or “swap to” and a name");
  await captureCard(page.locator('[data-anchor="voice/focus-bring-forward"]'), "focus-bring-forward-setting");
  await openSpokenRepliesSection(page, "Names & captions");
  const spoken = page.getByRole("checkbox", { name: "Say who you focused" });
  await expect(spoken).toBeChecked();
  await spoken.uncheck();
  await expect.poll(async () => (await (await page.request.get(daemon.baseURL + "/api/voice/config")).json()).config.focusSpoken).toBe(false);
  await captureCard(page.locator('[data-anchor="voice/focus-spoken"]'), "focus-spoken-setting");
  await expect(page.locator('[data-anchor="voice/focus-spoken"]')).toContainText("After “focus”, “switch to” or “swap to” and a name opens a conversation");
  await page.keyboard.press("Meta+k");
  // The new verbs find both settings.
  await page.getByRole("combobox", { name: "Search everything" }).fill("swap to");
  await expect(page.getByRole("option", { name: /^Bring Mission Control forward, setting/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /^Say who you focused, setting/ })).toBeVisible();
  await page.getByRole("combobox", { name: "Search everything" }).fill("Bring Mission Control forward");
  await page.getByRole("option", { name: /^Bring Mission Control forward, setting/ }).click();
  await expect(page.getByRole("tablist", { name: "Voice settings" }).getByRole("tab", { name: "Names & routing", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-anchor="voice/focus-bring-forward"]')).toBeVisible();
});

// The audio measurement (docs/voice.md, "Focus command measurements"): the labeled corpus spoken through
// the release Swift listener into the router, as the prefix-recovery measurement is run.

/** The corpus roster as the router reads it, to tell a notice from a row the same way the router does. */
const AUDIO_ROSTER: SpokenName[] = FOCUS_CORPUS_ROSTER.map(name => ({
  name, key: "task:" + name, kind: "session", taskId: name, sessionId: "s:" + name, role: "Builds", colorId: null, agent: "claude", state: "running",
}));
/** The address rules that send a message to the agent they name. */
const ROUTE_RULES = new Set(["exact", "phonetic", "recovered-prefix", "second-name", "picked"]);

/** What one Recently heard entry did, in the corpus's terms. */
function focusOutcomeOf(entry: HeardEntry): FocusOutcome {
  if (entry.rule === "focus-unsure") return `ask:${(entry.suggested ?? []).join("/")}`;
  if (entry.rule !== "focus") return "none";
  if (entry.matchedName) return `focus:${entry.matchedName}`;
  // An unknown name: Always-on shows the notice only for what `focusUnknownNameNotice` allows, as the router does.
  const parse = parseVoiceVerbCommand(entry.text, AUDIO_ROSTER);
  return parse && focusUnknownNameNotice(parse, false) ? "notice" : "row";
}

/** The agent an ordinary address sent the entry to, if any. */
const routeOf = (entry: HeardEntry) => ROUTE_RULES.has(entry.rule) && entry.matchedName ? entry.matchedName : null;
/** An entry that moved the view, asked, showed a notice, opened a card or controlled one. */
const acted = (entry: HeardEntry) => !["none", "row"].includes(focusOutcomeOf(entry)) || routeOf(entry) !== null ||
  ["unsure", "resolving", "control"].includes(entry.outcome);

const words = (text: string) => text.toLowerCase().split(/\s+/u).map(word => word.replace(/[^a-z0-9']/gu, "")).filter(Boolean);

/**
 * How long before its case's speech onset a capture may be dated. A capture is dated where the voice detector
 * opened: usually about 150 ms before the first word, but the runs found up to 2 s. Consecutive onsets are at
 * least 5.5 s apart (the speech and 4.5 s of silence), so 3 s still leaves every entry with its own case. The
 * report keeps each entry's offset, and its summary the earliest and latest.
 */
const ONSET_LEAD_MS = 3000;

interface FocusRow {
  id: string; label: string; said: string; voice: string; noise?: string; expected: FocusOutcome;
  heard: string[]; rules: string[]; entryIds: string[];
  /** Each entry's time from its case's speech onset, in ms. */
  offsetsMs: number[];
  /** The first entry in the window that focused, asked or showed a notice; else a row; else none. */
  outcome: FocusOutcome;
  /** Every entry's outcome in the window, for the wrong-agent check. */
  outcomes: FocusOutcome[];
  /** Agents an ordinary address in the window sent to. */
  routes: string[];
  /** The recognized word where the verb was said, when the speech had the verb. */
  verb: string | null;
  /** The name the grammar read from the recognized text, when it read a command. */
  name: string | null;
}

function scoreWindows(windows: FocusWindow[], entries: HeardEntry[], fedAt: number): FocusRow[] {
  return windows.map(({ case: item, onsetMs, endMs }, index) => {
    // A case owns the entries dated from just before its speech to just before the next case's speech.
    const until = windows[index + 1] ? windows[index + 1]!.onsetMs - ONSET_LEAD_MS : endMs;
    const inside = entries.filter(entry => entry.time - fedAt >= onsetMs - ONSET_LEAD_MS && entry.time - fedAt < until);
    const outcomes = inside.map(focusOutcomeOf);
    const outcome = outcomes.find(o => o !== "none" && o !== "row") ?? outcomes.find(o => o === "row") ?? "none";
    const said = words(item.text);
    const at = said.indexOf("focus");
    const heardWords = words(inside.map(entry => entry.text).join(" "));
    // The verb's spelling: "focus" itself wherever the first six words have it, else the word in the verb's place.
    const verb = at < 0 ? null : heardWords.slice(0, 6).includes("focus") ? "focus" : heardWords[at] ?? "(nothing)";
    const parsed = inside.map(entry => parseVoiceVerbCommand(entry.text, AUDIO_ROSTER)).find(Boolean);
    return { id: item.id, label: item.label, said: item.text, voice: item.voice, ...(item.noise && { noise: item.noise }),
      expected: FOCUS_AUDIO_SAID_AS[item.id] ?? expectedFocusOutcome(item, false), heard: inside.map(entry => entry.text),
      rules: inside.map(entry => entry.rule), entryIds: inside.map(entry => entry.id), offsetsMs: inside.map(entry => entry.time - fedAt - onsetMs), outcome, outcomes, routes: inside.flatMap(entry => routeOf(entry) ?? []),
      verb, name: parsed?.nameText ?? null };
  });
}

function summarizeFocus(cases: readonly FocusCase[], rows: FocusRow[]) {
  // Each case's text is its own within a set, so the decisive outcome is looked up by what was said.
  const outcomes = new Map(rows.map(row => [row.said, row.outcome]));
  // A spelling said aloud is the word it sounds like: score it as that, as its row's expectation does.
  const played = cases.filter(item => outcomes.has(item.text))
    .map(item => FOCUS_AUDIO_SAID_AS[item.id] ? { ...item, gold: FOCUS_AUDIO_SAID_AS[item.id]!, held: undefined } : item);
  const score = scoreFocusCorpus(played, text => outcomes.get(text)!);
  const tally = (values: (string | null)[]) => Object.fromEntries([...new Set(values.filter(v => v !== null))]
    .map(value => [value, values.filter(v => v === value).length] as const).toSorted((a, b) => b[1] - a[1]));
  return {
    ...score,
    // Every entry in a window, not only the decisive one: a second focus of the wrong agent counts too.
    wrongAgentEntries: rows.flatMap(row => row.outcomes.filter(o => wrongAgent(row.expected, o)).map(o => `${row.id} ${row.said}: ${o}`)),
    byOutcome: tally(rows.map(row => `${row.label} -> ${row.outcome === row.expected ? "as labeled" : row.outcome}`)),
    // A message sent to an agent from a case that was not a message to anyone: reported, not part of the bar.
    unintendedSends: rows.filter(row => row.label !== "mention" && row.routes.length).map(row => `${row.id} ${row.said} -> ${row.heard.join(" | ")}: sent to ${row.routes.join(", ")}`),
    verbSpellings: tally(rows.map(row => row.verb)),
    // How far from its case's speech onset an entry was dated, earliest and latest, against ONSET_LEAD_MS.
    offsetsMs: [Math.min(...rows.flatMap(row => row.offsetsMs)), Math.max(...rows.flatMap(row => row.offsetsMs))],
    namesHeard: Object.fromEntries(rows.filter(row => row.expected.startsWith("focus:") || row.expected.startsWith("ask:"))
      .map(row => [row.id, `${row.said} -> ${row.name ?? "(no command)"}`])),
  };
}

test("native Always-on audio through recognition and the router: the focus command on the development set and the holdout",
  async ({ dashboard: page, daemon }) => {
    const models = process.env.MISSION_LONG_VOICE_MODELS;
    test.skip(process.platform !== "darwin" || !models, "Requires installed macOS FluidAudio models");
    test.setTimeout(3_600_000);
    const clips = operatorFocusClips(process.env.MISSION_FOCUS_COMMAND_HUMAN_WAV, FOCUS_CORPUS_CASES);
    const sets = ((process.env.MISSION_FOCUS_COMMAND_SETS ?? "dev,holdout,human").split(",") as FocusSet[])
      .filter(set => set !== "human" || clips);
    await setupCards(page, daemon, 12);
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", {
      data: { endOfSpeechMs: 2000, listeningMode: "always-on", transcriptWords: 100, showTranscript: true, focusSpoken: false },
    })).ok()).toBe(true);
    // Fourteen call-signed sessions: the whole corpus roster, so "focus Steven" has Steve and Stevie to doubt between.
    for (const name of FOCUS_CORPUS_ROSTER) await runningAgent(page, daemon, name);
    await page.goto(daemon.baseURL + "/#/fleet");
    const report: Record<string, unknown> = { roster: FOCUS_CORPUS_ROSTER, models: models!.split("/").pop(), human: !!clips, sets };
    // Labels, recognized text and scores only, never audio. Rewritten after every set, so a long run can be read early.
    const dir = artifactsDir("voice-focus-command");
    mkdirSync(dir, { recursive: true });
    const out = join(dir, `audio-${Date.now()}.json`);
    const results: Partial<Record<FocusSet, { rows: FocusRow[]; summary: ReturnType<typeof summarizeFocus>; unmatched: object[] }>> = {};
    for (const [index, set] of sets.entries()) {
      const cases = set === "dev" ? FOCUS_DEVELOPMENT_CASES : set === "holdout" ? FOCUS_HOLDOUT_CASES : FOCUS_CORPUS_CASES;
      const playlist = focusPlaylist(daemon.home, set, cases, clips ?? undefined);
      if (index > 0) {
        // The previous listener process has exited; let its hello lapse so the next one may take capture.
        await expect.poll(async () => (await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json()).state.mode,
          { timeout: 60_000 }).toBe("unavailable");
      }
      const known = new Set((await heard(page, daemon)).map(entry => entry.id));
      // Recently heard keeps only the 50 newest captures, fewer than a playlist has, so collect them as they arrive.
      const seen = new Map<string, HeardEntry>();
      const cancelled = new Set<string>();
      const collect = async () => {
        for (const entry of await heard(page, daemon)) {
          if (known.has(entry.id)) continue;
          seen.set(entry.id, entry);
          // A card left asking could take the next case's words as its answer: withdraw it, keeping its row.
          if (["unsure", "resolving"].includes(entry.outcome) && !cancelled.has(entry.id)) {
            cancelled.add(entry.id);
            await page.request.post(`${daemon.baseURL}/api/voice/cards/${encodeURIComponent(entry.id)}/cancel`);
          }
        }
        // A focus leaves the caret in a message box, which would take the next case as dictation. Each case is
        // measured with no field focused, as an operator speaking from the board would.
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      };
      let playing = true;
      const collecting = (async () => { while (playing) { await collect(); await new Promise(resolve => setTimeout(resolve, 1000)); } })();
      let fedAt: number;
      try {
        fedAt = await nativeListener(daemon, models!, playlist.wav);
        await expect.poll(async () => (await heard(page, daemon)).filter(entry => !known.has(entry.id) && entry.outcome === "pending").length,
          { timeout: 60_000 }).toBe(0);
      } finally {
        playing = false;
        await collecting;
      }
      await collect();
      const entries = [...seen.values()].toSorted((a, b) => a.time - b.time);
      const rows = scoreWindows(playlist.windows, entries, fedAt);
      // Every heard entry is scored in a case's window or listed here, by ID: one in the lead-in, the tail or
      // between windows could otherwise act unseen.
      const scored = new Set(rows.flatMap(row => row.entryIds));
      const unmatched = entries.filter(entry => !scored.has(entry.id))
        .map(entry => ({ id: entry.id, text: entry.text, rule: entry.rule, outcome: focusOutcomeOf(entry), route: routeOf(entry),
          // Withdrawing an unsure card rewrites its outcome to cancelled: it opened a card all the same.
          acted: acted(entry) || cancelled.has(entry.id), ms: entry.time - fedAt }));
      results[set] = { rows, summary: summarizeFocus(cases, rows), unmatched };
      report[set] = results[set];
      writeFileSync(out, JSON.stringify(report, null, 1));
    }
    console.log(`Focus command audio report: ${out}`);
    for (const set of sets) {
      const { rows, summary, unmatched } = results[set]!;
      console.log(set, JSON.stringify({ cases: summary.cases, correct: summary.correct, misses: summary.misses.length,
        falseTriggers: summary.falseTriggers.length, wrongAgents: summary.wrongAgentEntries.length, unintendedSends: summary.unintendedSends,
        offsetsMs: summary.offsetsMs, verbSpellings: summary.verbSpellings }));
      // The bar: no focus of the wrong agent, and no focus at all when none was meant, from any entry in any window.
      expect(summary.wrongAgentEntries, `${set}: wrong agents`).toEqual([]);
      // A message to an agent that contains the verb ("Luna, focus on the failing test.") goes to that agent or nowhere.
      const opening = (text: string) => FOCUS_CORPUS_ROSTER.find(name => text.startsWith(name + ","));
      expect(rows.filter(row => row.label === "mention" && opening(row.said) && row.routes.some(name => name !== opening(row.said)))
        .map(row => ({ id: row.id, heard: row.heard, routes: row.routes })), `${set}: name-first mentions sent elsewhere`).toEqual([]);
      // Nothing outside the scored windows may act: no focus, ask, notice, card or control.
      expect(unmatched.filter(entry => (entry as { acted: boolean }).acted), `${set}: actions outside every case's window`).toEqual([]);
    }
  });
