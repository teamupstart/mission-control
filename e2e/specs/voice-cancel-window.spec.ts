import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { enableVoice, say, sayAccepted, voiceToken } from "../fixtures/voice.ts";
import { runningAgent, setupCards } from "../fixtures/voice-cards.ts";

const EVIDENCE = process.env.MC_E2E_EVIDENCE ? artifactsDir("voice-cancel-window") : null;

async function capture(target: Page | Locator, name: string): Promise<void> {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
}

/**
 * Record every countdown the page draws, as it is drawn. A countdown lasts as long as the daemon's
 * window, 0.5 s or 1 s of real time, so polling for its text can miss it entirely on a loaded host.
 * The observer sees each render, and the spec asserts on what was seen.
 */
async function watchCountdowns(page: Page) {
  await page.evaluate(() => {
    const seen = new Set<string>();
    Reflect.set(window, "countdownsSeen", seen);
    const scan = () => {
      // A "≤" prefix says the page's clock calibration is still wide, as it is on a loaded host.
      // That is the confirmation-card specs' subject, so the number is what is recorded here.
      for (const el of document.querySelectorAll(".vc-seconds")) seen.add(`toast ${el.textContent?.replace("≤", "")}`);
      for (const el of document.querySelectorAll('[role="status"]')) {
        const footer = /submits in ≤?([\d.]+s)/.exec(el.textContent ?? "");
        if (footer) seen.add(`footer submits in ${footer[1]}`);
      }
    };
    new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    scan();
  });
  return {
    seen: () => page.evaluate(() => [...(Reflect.get(window, "countdownsSeen") as Set<string>)]),
    /** Forget what was seen, so the next assertion can only be met by the next countdown. */
    reset: () => page.evaluate(() => (Reflect.get(window, "countdownsSeen") as Set<string>).clear()),
  };
}

async function readCancelWindow(daemon: DaemonHandle): Promise<{ enabled: boolean; seconds: number }> {
  const response = await fetch(`${daemon.baseURL}/api/voice/config`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { config: { cancelWindow: { enabled: boolean; seconds: number } } }).config.cancelWindow;
}

test("Settings > Voice > Cancel window offers 0.5 s and 1 s, persists across reload and restart, syncs across windows, and preserves Off", async ({ dashboard: page, context, daemon }) => {
  await enableVoice(daemon);
  await page.goto(`${daemon.baseURL}/#/settings/voice`);
  const select = page.getByRole("combobox", { name: "Cancel window", exact: true });
  await expect(select).toBeVisible();
  await expect(select).toHaveValue("4");

  const options = await select.locator("option").evaluateAll((els) =>
    els.map((el) => ({ value: (el as HTMLOptionElement).value, label: el.textContent ?? "" })),
  );
  expect(options).toEqual([
    { value: "0.5", label: "0.5 s" },
    { value: "1", label: "1 s" },
    { value: "2", label: "2 s" },
    { value: "3", label: "3 s" },
    { value: "4", label: "4 s" },
    { value: "5", label: "5 s" },
    { value: "6", label: "6 s" },
    { value: "8", label: "8 s" },
    { value: "10", label: "10 s" },
    { value: "15", label: "15 s" },
    { value: "20", label: "20 s" },
    { value: "30", label: "30 s" },
    { value: "off", label: "Off" },
  ]);

  const peer = await context.newPage();
  try {
    await peer.goto(`${daemon.baseURL}/#/settings/voice`);
    const peerSelect = peer.getByRole("combobox", { name: "Cancel window", exact: true });
    await expect(peerSelect).toHaveValue("4");

    await select.selectOption("0.5");
    await expect.poll(() => readCancelWindow(daemon)).toEqual({ enabled: true, seconds: 0.5 });
    await expect(peerSelect).toHaveValue("0.5", { timeout: 10_000 });
    await page.mouse.move(0, 0);
    await capture(page.locator('[data-anchor="voice/cancel-window"]'), "cancel-window-half-second");

    await page.reload();
    await expect(select).toHaveValue("0.5");

    await daemon.shutdown();
    await daemon.restart();
    await page.reload();
    await expect(select).toHaveValue("0.5");

    await select.selectOption("1");
    await expect.poll(() => readCancelWindow(daemon)).toEqual({ enabled: true, seconds: 1 });
    await page.reload();
    await expect(select).toHaveValue("1");

    await select.selectOption("off");
    await expect.poll(() => readCancelWindow(daemon)).toEqual({ enabled: false, seconds: 1 });
    await page.reload();
    await expect(select).toHaveValue("off");

    await select.selectOption("4");
    await expect.poll(() => readCancelWindow(daemon)).toEqual({ enabled: true, seconds: 4 });

    // A saved half-second duration outside the preset menu stays offered in sorted order.
    const saved = await page.request.put(`${daemon.baseURL}/api/voice/config`, {
      data: { cancelWindow: { enabled: true, seconds: 1.5 } },
    });
    expect(saved.ok()).toBe(true);
    await page.reload();
    await expect(select).toHaveValue("1.5");
    const customLabels = await select.locator("option").allTextContents();
    expect(customLabels.slice(0, 4)).toEqual(["0.5 s", "1 s", "1.5 s", "2 s"]);
  } finally {
    await peer.close();
  }
});

test("0.5-second, 1-second and Off cancel windows drive countdown display, spoken cancellation, and eventual delivery and answer submission", async ({ dashboard: page, browser, daemon }) => {
  await setupCards(page, daemon, 0.5);
  const steve = await runningAgent(page, daemon, "Steve");
  const countdowns = await watchCountdowns(page);

  const pending = page.getByRole("status").filter({ hasText: "To Steve" }).filter({
    has: page.getByRole("button", { name: "Cancel", exact: true }),
  });

  // 0.5 s: toast displays 0.5s and transitions to Sent to Steve once delivered.
  await say(daemon, "Steve, deliver half second");
  await expect.poll(countdowns.seen).toContain("toast 0.5s");
  await expect(page.getByRole("status").filter({ hasText: "Sent to Steve" })).toBeVisible({ timeout: 5_000 });
  await expect.poll(() => withDaemonDb(daemon, (db) =>
    db.prepare("SELECT spoken_words FROM session_spoken_turns ORDER BY rowid").all().map((row) => row.spoken_words),
  )).toEqual(["deliver half second"]);

  // 0.5 s: spoken cancel stops delivery without an intermediate DOM await inside the 500 ms window.
  await say(daemon, "Steve, cancel half second");
  await say(daemon, "cancel");
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Cancelled" }).last()).toBeVisible();

  // 0.5 s floating pill: cancel immediately after arming, while holding every frame after the
  // countdown and pausing the pill's clock so text, geometry, and evidence capture never race the
  // 500 ms deadline. Playwright controls every clock in a context. Keep the dashboard on real time
  // and pause the pill before it calibrates its countdown against the daemon.
  //
  // The daemon's window is real time, and the pill page is still starting while the two utterances
  // post. Posted one after the other, the Cancel can land after the 500 ms (a failed run's pill read
  // "Sending…", the daemon having started delivery). One capture with a separator word routes the
  // Cancel at the card it follows in the same request, whatever the latency between requests.
  const pill = await browser.newPage();
  try {
    await pill.addInitScript(() => {
      const NativeEventSource = window.EventSource;
      window.EventSource = class extends NativeEventSource {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init);
          this.addEventListener("message", (event) => {
            if (!event.isTrusted) return;
            const frame = JSON.parse(event.data);
            // Keep the live countdown and hold whatever follows it: the outcome, and the pending frame
            // without a deadline that a delivery in flight publishes ("Sending…").
            if (frame.type === "voice_card" && frame.card.id.startsWith("pill-half") && (frame.card.state !== "pending" || frame.card.deadline === null)) {
              event.stopImmediatePropagation();
              window.addEventListener("release-pill-outcome", () => {
                this.dispatchEvent(new MessageEvent("message", { data: event.data }));
              }, { once: true });
            }
          });
        }
      };
    });
    const freezeAt = Date.now();
    await pill.clock.install({ time: freezeAt - 60_000 });
    await pill.clock.pauseAt(freezeAt);
    await pill.goto(`${daemon.baseURL}/#/voice/pill`);
    await expect(pill.locator(".voice-pill")).toBeVisible();
    await sayAccepted(daemon, "Steve, pill half second, bagel, cancel", { id: "pill-half" });
    const ring = pill.locator(".vc-ring");
    await expect(ring).toHaveText("0.5");
    await expect(ring).toHaveAttribute("data-fractional", "");
    const fits = await ring.evaluate((el) => {
      const inner = el.querySelector("span")!;
      const innerRect = inner.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(inner);
      const textRect = range.getBoundingClientRect();
      return textRect.left >= innerRect.left - 0.5
        && textRect.right <= innerRect.right + 0.5
        && textRect.top >= innerRect.top - 0.5
        && textRect.bottom <= innerRect.bottom + 0.5;
    });
    expect(fits).toBe(true);
    await capture(pill.locator(".voice-card[data-pill]"), "pill-half-second");
    await pill.evaluate(() => window.dispatchEvent(new Event("release-pill-outcome")));
    await expect(pill.getByRole("status").filter({ hasText: "Cancelled" })).toBeVisible();
  } finally {
    await pill.close();
  }

  // 0.5 s voice answer in the Attention inbox: spoken cancel keeps the question open;
  // a second answer displays submits in 0.5s and resolves the question.
  const filed = await page.request.post(`${daemon.baseURL}/mcp/reviews`, {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title: "Which build should run?", body: "Which build should run?" },
  });
  expect(filed.ok(), await filed.text()).toBe(true);
  const reviewId = (await filed.json()).id as string;

  const reportedOpen = page.waitForResponse((res) =>
    res.ok() && res.url().endsWith("/api/voice/open-cards")
    && (res.request().postDataJSON()?.cards as { id: string }[] | undefined)?.some((c) => c.id === reviewId) === true,
  );
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expectContentClearsBorder(inbox);
  await reportedOpen;
  const reviewCard = inbox.locator(".review").filter({ hasText: "Which build should run?" });
  const answerFooter = reviewCard.getByRole("status");

  await say(daemon, "Steve, answer: cancel this answer");
  await say(daemon, "cancel");
  await expect(answerFooter).toHaveCount(0);
  await page.waitForTimeout(600);
  const stillPending = await (await page.request.get(`${daemon.baseURL}/api/reviews/${reviewId}`)).json();
  expect(stillPending.status).toBe("pending");

  await say(daemon, "Steve, answer: nightly");
  await expect.poll(countdowns.seen).toContain("footer submits in 0.5s");
  await capture(answerFooter, "answer-footer-half-second");
  await expect.poll(async () => (await (await page.request.get(`${daemon.baseURL}/api/reviews/${reviewId}`)).json())).toMatchObject({
    status: "answered",
    response: "nightly",
  });
  await page.keyboard.press("Escape");

  // 1 s: toast displays 1s, spoken cancel after 550 ms stops delivery, and an uncancelled message delivers.
  expect((await page.request.put(`${daemon.baseURL}/api/voice/config`, {
    data: { cancelWindow: { enabled: true, seconds: 1 } },
  })).ok()).toBe(true);
  await countdowns.reset();
  await say(daemon, "Steve, cancel one second");
  await expect.poll(countdowns.seen).toContain("toast 1s");
  await page.waitForTimeout(550);
  await say(daemon, "cancel");
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Cancelled" }).last()).toBeVisible();

  await countdowns.reset();
  await say(daemon, "Steve, deliver one second");
  await expect.poll(countdowns.seen).toContain("toast 1s");
  await expect(pending).toHaveCount(0, { timeout: 5_000 });
  await expect.poll(() => withDaemonDb(daemon, (db) =>
    db.prepare("SELECT spoken_words FROM session_spoken_turns ORDER BY rowid").all().map((row) => row.spoken_words),
  )).toEqual(["deliver half second", "deliver one second"]);

  // Off: no pending cancel card is shown and the message is recorded as delivered.
  expect((await page.request.put(`${daemon.baseURL}/api/voice/config`, {
    data: { cancelWindow: { enabled: false } },
  })).ok()).toBe(true);
  await say(daemon, "Steve, immediate off delivery");
  await expect(pending).toHaveCount(0);
  await expect.poll(() => withDaemonDb(daemon, (db) =>
    db.prepare("SELECT spoken_words FROM session_spoken_turns ORDER BY rowid").all().map((row) => row.spoken_words),
  )).toEqual(["deliver half second", "deliver one second", "immediate off delivery"]);
});
