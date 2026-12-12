import type { Locator, Page } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import type { HeardEntry } from "../../src/shared/voice-routing.ts";
import { expect, test } from "../fixtures/test.ts";
import { captureCard, holdToTalk, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { beListener, postAsListener, say } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// Every voice card that only reports a status dismisses on a click (docs/voice.md), "Not sent" notices
// and a stopped recipient's card included; a card that still needs the operator ignores a click on its body.

const NO_RECIPIENTS = "Not sent. No recipients are running.";
const WORDS = "Check how the title fits in the conversation window.";

const status = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });

/** Drag across the notice's words, as an operator selecting them to copy would. */
async function selectWords(page: Page, words: Locator) {
  const box = (await words.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 6);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height - 6, { steps: 8 });
  await page.mouse.up();
}

test("a push-to-talk Not sent notice hides on a click, keeps its words selectable and in Recently heard", async ({ dashboard: page, daemon }) => {
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    await hold(WORDS);
    const notice = status(page, NO_RECIPIENTS);
    await expect(notice).toContainText(WORDS);
    const dismiss = notice.getByRole("button", { name: "Dismiss: " + NO_RECIPIENTS });
    await expect(dismiss).toHaveAccessibleDescription("Dismiss this confirmation");
    await expect(notice).toHaveCSS("cursor", "pointer");
    await page.mouse.move(0, 0);
    await captureCard(notice, "notice-not-sent-before-click");

    // A drag that selects the words to copy ends in a click, and the notice stays with them selected.
    await selectWords(page, notice.getByText(WORDS));
    await expect.poll(() => page.evaluate(() => getSelection()?.toString() ?? "")).toMatch(/title fits in the conversation/u);
    await page.waitForTimeout(500);
    await expect(notice).toBeVisible();
    await captureCard(notice, "notice-not-sent-words-selected");

    // A plain click, on the words or anywhere else on the card, hides it at once.
    const clicked = Date.now();
    await notice.getByText(WORDS).click();
    await expect(notice).toHaveCount(0, { timeout: 2000 });
    expect(Date.now() - clicked).toBeLessThan(2000);

    // The words are still recoverable: Recently heard keeps them with the reason.
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    expect(entries.filter(entry => entry.text === WORDS).map(entry => [entry.rule, entry.outcome, entry.detail]))
      .toEqual([["unaddressed-hold", "cancelled", NO_RECIPIENTS]]);
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const row = page.getByRole("region", { name: "Recently heard" }).getByRole("row").filter({ hasText: WORDS });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(NO_RECIPIENTS);
    await captureCard(page.getByRole("region", { name: "Recently heard" }), "notice-not-sent-recently-heard");
  } finally {
    stop();
  }
});

test("clicking a Not sent notice closes only that card, and the countdown beside it keeps running", async ({ dashboard: page, daemon }) => {
  await runningAgent(page, daemon, "Steve");
  const { hold, stop } = await holdToTalk(page, daemon);
  try {
    await hold("Steve, check the build");
    const pending = status(page, "check the build");
    await expect(pending.getByRole("button", { name: "Send now" })).toBeVisible();
    await hold("Steve.");
    const notice = status(page, "Not sent. Say a message after the name.");
    await expect(notice).toBeVisible();
    await expect(page.locator(".voice-card")).toHaveCount(2);
    await page.mouse.move(0, 0);
    await captureCard(page.locator(".voice-card-stack"), "notice-bare-name-beside-countdown");

    const seconds = async () => Number((await pending.locator(".vc-seconds").textContent())!.replace(/\D/gu, ""));
    const before = await seconds();
    const noticeBox = (await notice.boundingBox())!;
    // An open countdown sits at the bottom of the corner stack, under the notice.
    const pendingBox = (await pending.boundingBox())!;
    expect(pendingBox.y).toBeGreaterThan(noticeBox.y);
    await notice.click({ position: { x: 24, y: noticeBox.height / 2 } });
    await expect(notice).toHaveCount(0);
    // The countdown does not move or jump, and keeps its own clock and controls.
    expect(await pending.boundingBox()).toEqual(pendingBox);
    await expect.poll(seconds).toBeLessThan(before);
    await expect(pending.getByRole("button", { name: "Send now" })).toBeVisible();
    await page.mouse.move(0, 0);
    await captureCard(page.locator(".voice-card-stack"), "notice-bare-name-after-click");

    // A countdown and a recipient choice still need the operator, so a click on the body leaves them.
    await pending.getByText("check the build").click();
    await expect(pending.getByRole("button", { name: "Send now" })).toBeVisible();
    await pending.getByRole("button", { name: "Cancel", exact: true }).click();
    await hold("Thank you.");
    const picker = status(page, "Who is this for?");
    await expect(picker.getByRole("button", { name: /^Dismiss/ })).toHaveCount(0);
    await picker.getByText("Thank you.").click();
    await expect(picker.getByRole("button", { name: /Steve/ })).toBeVisible();
    await picker.getByRole("button", { name: "Cancel", exact: true }).click();
  } finally {
    stop();
  }
});

test("a Not sent notice with a Recently heard link opens it from the link, and hides on a click or from the keyboard", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 2);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } })).ok()).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3" });
  const detail = "Not sent: a spoken reply started during this hold. Say it again.";
  const drop = async (revision: number) => {
    const response = await postAsListener(daemon, "/voice/listener/dropped?revision=grant:" + revision,
      { reason: "speech-to-play", released: false, holdMs: 1452, phrases: 1 });
    expect(await response.json()).toEqual({ accepted: true });
  };
  try {
    await drop(1);
    const notice = status(page, detail);
    await expect(notice.getByRole("button", { name: "Dismiss: " + detail })).toHaveCount(1);
    // The link keeps its own click: it opens Recently heard and leaves the notice on screen.
    await notice.getByRole("button", { name: "Recently heard" }).click();
    await expect(page.getByRole("region", { name: "Recently heard" }).getByRole("row").filter({ hasText: detail })).toHaveCount(1);
    await expect(notice).toBeVisible();
    await page.mouse.move(0, 0);
    await captureCard(notice, "notice-dropped-hold");
    await notice.click({ position: { x: 24, y: 12 } });
    await expect(notice).toHaveCount(0, { timeout: 2000 });

    // Tab reaches the notice's Dismiss button, and Return closes it.
    await drop(2);
    const again = status(page, detail);
    const dismiss = again.getByRole("button", { name: "Dismiss: " + detail });
    await page.locator("body").focus();
    for (let i = 0; i < 400 && !(await dismiss.evaluate(el => el === document.activeElement)); i++) await page.keyboard.press("Tab");
    await expect(dismiss).toBeFocused();
    await captureCard(page.locator(".voice-card-stack"), "notice-dropped-hold-focused");
    await page.keyboard.press("Enter");
    await expect(again).toHaveCount(0);
  } finally {
    listener.stop();
  }
});

for (const surface of ["pill", "popover"] as const) {
  test(`the ${surface} hides a Not sent notice on a click and on Return`, async ({ dashboard: page, daemon }) => {
    const { hold, stop } = await holdToTalk(page, daemon);
    try {
      await page.goto(daemon.baseURL + "/#/voice/" + surface);
      await hold(WORDS);
      const notice = status(page, NO_RECIPIENTS);
      await expect(notice).toContainText(WORDS);
      await page.mouse.move(0, 400);
      await captureCard(page.locator(".voice-standalone"), "notice-not-sent-" + surface);
      await notice.click();
      await expect(notice).toHaveCount(0, { timeout: 2000 });

      await hold(WORDS);
      await status(page, NO_RECIPIENTS).getByRole("button", { name: "Dismiss: " + NO_RECIPIENTS }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("status").filter({ hasText: NO_RECIPIENTS })).toHaveCount(0);
    } finally {
      stop();
    }
  });
}

test("a finished session's card hides on a click, and Start a follow-up task opens the draft and closes it", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: false } } })).ok()).toBe(true);
  const steve = await runningAgent(page, daemon, "Steve");
  expect((await page.request.post(daemon.baseURL + "/api/tasks/" + steve.task!.id + "/complete", { data: { outcome: "Done" } })).ok()).toBe(true);
  await say(daemon, "Steve, check again");
  const done = status(page, "Steve has finished");
  await expect(done).toContainText("Completed sessions are not resumed.");
  await page.mouse.move(0, 0);
  await captureCard(done, "notice-finished-before-click");
  // The operator's report: a click on the card's body hides it at once, well inside its reading interval.
  await done.getByText("Completed sessions are not resumed.").click();
  await expect(done).toHaveCount(0, { timeout: 2000 });

  // The keyboard reaches the same dismissal through a named Dismiss control.
  await say(daemon, "Steve, check again");
  await expect(done.getByRole("button", { name: "Dismiss: Steve has finished" })).toHaveAccessibleDescription("Dismiss this confirmation");
  await expect(done).toHaveCSS("cursor", "pointer");
  // The button runs its own action: the follow-up draft opens on Steve's repository, then the card goes.
  await done.getByRole("button", { name: "Start a follow-up task" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog.getByPlaceholder("search repos or type a path…")).toHaveValue(daemon.repo);
  await expect(done).toHaveCount(0);
});

test("a stopped resident's card hides on a click, keeps a refused Relaunch's reason, and clears when the resident runs again", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: false } } })).ok()).toBe(true);
  const created = await page.request.post(daemon.baseURL + "/api/residents/profiles", { data: { settings: { loop: { enabled: true },
    identity: { name: "Marlowe", description: "Reviews builds" }, persona: { personaId: "builtin:code-risk-reviewer" } } } });
  expect(created.ok(), await created.text()).toBe(true);
  const profile = await created.json() as { id: string };
  const stopped = status(page, "Marlowe isn't running");
  const relaunch = stopped.getByRole("button", { name: "Relaunch Marlowe" });

  // A click on the body hides it at once, well inside its reading interval.
  await say(daemon, "Marlowe, check the build");
  await expect(stopped).toContainText("Relaunch, then say it again.");
  await page.mouse.move(0, 0);
  await captureCard(stopped, "notice-stopped-resident-before-click");
  await stopped.getByText("Relaunch, then say it again.").click();
  await expect(stopped).toHaveCount(0, { timeout: 2000 });

  // The button keeps its own click: a refused relaunch keeps the card with its reason, ready to retry.
  // (voice-outcome-cards.spec.ts covers the accepted relaunch that closes it.)
  await page.route("**/api/residents/profiles/*/launch", route => route.fulfill({ status: 503, json: { error: "Try the launch again" } }));
  await page.clock.install();
  await say(daemon, "Marlowe, check the build");
  await expect(stopped.getByRole("button", { name: "Dismiss: Marlowe isn't running" })).toHaveCount(1);
  await relaunch.click();
  await expect(stopped).toContainText("Try the launch again");
  await expect(relaunch).toBeEnabled();
  await page.mouse.move(0, 0);
  await captureCard(stopped, "notice-stopped-resident-relaunch-refused");

  // However the resident starts again, its card has nothing left to say and clears itself.
  const launched = await page.request.post(daemon.baseURL + "/api/residents/profiles/" + profile.id + "/launch",
    { data: { repoRoot: daemon.repo, requestId: "relaunch-elsewhere" } });
  expect(launched.ok(), await launched.text()).toBe(true);
  await expect(stopped).toHaveCount(0, { timeout: 30_000 });
  expect(((await (await page.request.get(daemon.baseURL + "/api/sessions")).json()) as Session[]).some(session => session.task?.kind === "resident")).toBe(true);
});
