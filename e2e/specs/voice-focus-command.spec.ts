import type { Page } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import type { HeardEntry } from "../../src/shared/voice-routing.ts";
import { expect, test } from "../fixtures/test.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { beListener, beSpeaker, enableVoice, sayAccepted, startSpeech } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

// "focus Steve": open that agent's conversation and put the caret at the end of its message box,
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
  await openVoiceTab(page, "Spoken replies");
  const spoken = page.getByRole("checkbox", { name: "Say who you focused" });
  await expect(spoken).toBeChecked();
  await spoken.uncheck();
  await expect.poll(async () => (await (await page.request.get(daemon.baseURL + "/api/voice/config")).json()).config.focusSpoken).toBe(false);
  await captureCard(page.locator('[data-anchor="voice/focus-spoken"]'), "focus-spoken-setting");
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("Bring Mission Control forward");
  await page.getByRole("option", { name: /^Bring Mission Control forward, setting/ }).click();
  await expect(page.getByRole("tablist", { name: "Voice settings" }).getByRole("tab", { name: "Names & routing", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-anchor="voice/focus-bring-forward"]')).toBeVisible();
});
