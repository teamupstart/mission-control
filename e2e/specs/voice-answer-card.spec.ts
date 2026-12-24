import type { Page, Locator } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { say, voiceToken } from "../fixtures/voice.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

async function selectedStyle(page: Page, design: string, selector: string, properties: string[]) {
  const reference = await page.context().newPage();
  try {
    await reference.goto(new URL(`../../docs/plans/voice-addressing-for-agents/mockup-${design}.html`, import.meta.url).href);
    return await reference.locator(selector).first().evaluate((el, props) =>
      Object.fromEntries(props.map(p => [p, getComputedStyle(el).getPropertyValue(p)])), properties);
  } finally {
    await reference.close();
    await page.bringToFront();
  }
}

async function expectStyle(element: Locator, styles: Record<string, string>) {
  for (const [property, value] of Object.entries(styles)) await expect(element).toHaveCSS(property, value);
}

test("answer, correct, cancel and submit through a question card or its countdown companion", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  // A window long enough that a slow host cannot expire it between two assertions; the test submits or
  // cancels explicitly and waits for the final expiry with a poll timeout that covers the window.
  await setupCards(page, daemon, 15);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "SQLite or Postgres for the cache?";
  const file = async (cwd: string, question: string, choices = true) => {
    const result = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
      data: { kind: "input", env: {}, cwd, title: question, body: question, snoozable: true,
        ...(choices && { decisions: [{ id: "q", question, allowOther: true, options: [
          { id: "sqlite", label: "SQLite", detail: "One file, no service to run." },
          { id: "postgres", label: "Postgres", recommended: true, detail: "Already runs for the job queue." },
        ] }] }) } });
    expect(result.ok(), await result.text()).toBe(true);
    return (await result.json()).id as string;
  };
  const read = async (id: string) => (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json();
  const open = async () => {
    const report = page.waitForResponse(r => r.url().endsWith("/api/voice/open-cards") && r.request().postDataJSON().cards.length > 0 && r.ok());
    await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
    await report;
    await expectContentClearsBorder(page.getByRole("dialog", { name: "Attention inbox" }));
  };
  const hintStyle = await selectedStyle(page, "voice-hints", "#a .vh-foot", ["gap", "padding-top", "border-top-style", "align-items"]);
  const footStyle = await selectedStyle(page, "answer-card-by-voice", "#d .av-foot", ["padding", "gap", "border-radius", "font-size"]);
  const keyStyle = await selectedStyle(page, "answer-card-by-voice", "#d .av-key", ["width", "height", "border-radius", "font-weight"]);
  const id = await file(steve.cwd, title);
  await open();
  const card = page.locator(".review").filter({ has: page.getByRole("heading", { name: title }) });
  const a = card.getByRole("radio", { name: /SQLite/ });
  const b = card.getByRole("radio", { name: /Postgres/ });
  await expect(card.locator(".vh-foot q")).toHaveText(["Steve, pick A", "Steve, select A"]);
  await expect(card.locator(".vh-foot")).toContainText("Focus the answer field to dictate your answer.");
  const row = page.locator(".inbox-item").filter({ has: card });
  await expectStyle(card.locator(".vh-foot"), hintStyle);
  const sqliteBadge = card.locator("label").filter({ hasText: "SQLite" }).locator(".av-key");
  const postgresBadge = card.locator("label").filter({ hasText: "Postgres" }).locator(".av-key");
  await expect(sqliteBadge).toBeVisible();
  await expect(sqliteBadge).toHaveText("A");
  await expect(postgresBadge).toBeVisible();
  await expect(postgresBadge).toHaveText("B");
  await expectStyle(sqliteBadge, keyStyle);
  await captureCard(row, "answer-rest");
  await say(daemon, "Steve, option C");
  await expect(page.getByText("No matching option.", { exact: true })).toBeVisible();
  await expect(card.getByRole("textbox")).toBeEmpty();
  await expect(card.getByRole("button", { name: "Submit now" })).toHaveCount(0);
  await captureCard(page, "answer-unavailable-choice");
  await say(daemon, "option B");
  await expect(b).not.toBeChecked();
  await say(daemon, "Steve, option B");
  await expect(b).toBeChecked();
  const footer = card.getByRole("status").filter({ hasText: "Submit now" });
  await expect(footer).toContainText("B · Postgres");
  await expect(card.locator(".vh-foot")).toHaveCount(0);
  await expect(footer.getByRole("button", { name: "Cancel" })).toHaveAccessibleDescription("Cancel this pending voice answer");
  await expect(footer.getByRole("button", { name: "Submit now" })).toHaveAccessibleDescription("Submit this voice answer before the countdown ends (Cmd+Enter)");
  await expect(footer).toContainText(/submits in ≤?\d+s/);
  await expectStyle(footer, footStyle);
  await captureCard(row, "answer-countdown");
  await footer.getByRole("button", { name: "Cancel" }).hover();
  await expect(page.locator(".tooltip").filter({ hasText: "Cancel this pending voice answer" })).toBeVisible();
  await captureCard(row, "answer-cancel-tooltip");
  await a.click();
  await expect(footer).toHaveCount(0);
  await say(daemon, "reply, option B");
  await expect(b).toBeChecked();
  await say(daemon, "cancel");
  await expect(footer).toHaveCount(0);
  await expect(a).toBeChecked();
  await say(daemon, "Steve, option B");
  // Deliver the click only after the new selection and countdown reach the DOM.
  const heldClick = page.waitForEvent("request", r => new URL(r.url()).pathname.endsWith("/send-now"));
  const release = Promise.withResolvers<void>();
  await page.route("**/api/voice/cards/*/send-now*", async route => {
    await release.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await footer.getByRole("button", { name: "Submit now" }).click();
    await heldClick;
    await say(daemon, "no, A");
    await expect(footer).toContainText("Changed to A · SQLite");
    const stale = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/send-now"));
    release.resolve();
    expect((await stale).status()).toBe(409);
    await expect(card.locator(".review-err")).toHaveCount(0);
    expect((await read(id)).status).toBe("pending");
  } finally {
    release.resolve();
  }
  await expect(footer).toContainText("Changed to A · SQLite");
  await expect(a).toBeChecked();
  await captureCard(row, "answer-switched");
  await expect.poll(async () => (await read(id)).selections).toEqual([{ decisionId: "q", selected: ["sqlite"], other: null }]);
  if (await page.getByRole("dialog", { name: "Attention inbox" }).isVisible()) await page.keyboard.press("Escape");
  const next = await file(steve.cwd, title);
  await say(daemon, "Steve, do X");
  const message = page.getByRole("status").filter({ hasText: "do X" });
  await message.getByRole("button", { name: "Send now" }).click();
  await expect(page.getByText("Held for Steve")).toBeVisible();
  expect((await read(next)).status).toBe("pending");
  await say(daemon, "Steve, option B");
  const companion = page.getByRole("status").filter({ hasText: "Voice answer" });
  await expect(companion.getByRole("button", { name: "Submit now" })).toBeVisible();
  await captureCard(companion, "answer-companion");
  await expect.poll(async () => (await read(next)).selections, { timeout: 60_000 })
    .toEqual([{ decisionId: "q", selected: ["postgres"], other: null }]);

  const nameless = await runningAgent(page, daemon, "");
  const free = await file(nameless.cwd, "Which benchmark first?");
  await open();
  const text = page.getByRole("textbox", { name: "Your answer: Which benchmark first?" });
  await expect(page.locator(".vh-foot")).toContainText("No spoken name");
  await captureCard(page.locator(".inbox-item").filter({ has: text }), "answer-nameless-hint");
  await say(daemon, "reply, neither yet");
  await expect(text).toHaveValue("neither yet");
  await captureCard(page.locator(".inbox-item").filter({ has: text }), "answer-written");
  await page.getByRole("button", { name: "Submit now" }).click();
  await expect.poll(async () => (await read(free)).selections).toEqual([{ decisionId: "q", selected: [], other: "neither yet" }]);
});

test("the held message and open question teach named dictation without punctuation", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "Which database should we use?";
  const filed = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title },
  });
  expect(filed.ok()).toBe(true);
  const { id } = await filed.json();
  await say(daemon, "Steve answer the email");
  await page.getByRole("button", { name: "Send now" }).click();
  const held = page.getByRole("status").filter({ hasText: "Held for Steve" });
  await expect(held.locator(".spoken-hint")).toContainText("Steve, my answer is …");
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toBeHidden();
  await captureCard(held, "named-dictation-held-r39");
  await held.getByRole("button", { name: "Open question" }).click();
  const dialog = page.getByRole("dialog", { name: "Review request" });
  await expectContentClearsBorder(dialog);
  await expect(dialog.locator(".vh-foot")).toContainText("Steve, my answer is …");
  await expect(dialog.getByRole("textbox")).toBeEmpty();
  await captureCard(dialog, "named-dictation-question-r39");
  await say(daemon, "Steve my answer is Postgres");
  await expect(dialog.getByRole("textbox")).toHaveValue("Postgres");
  const footer = dialog.getByRole("status").filter({ hasText: "Submit now" });
  await expect(footer.getByRole("button", { name: "Cancel" })).toBeVisible();
  // Submit now is the dialog's default while a voice answer is pending, so the keyboard presses it.
  const submitNow = footer.getByRole("button", { name: "Submit now" });
  await expect.soft(submitNow).toHaveAttribute("data-dialog-default", "keep-open");
  await submitNow.focus();
  // The countdown also submits the answer when it runs out, so the answer arriving proves nothing
  // about the press. The press itself is the explicit send-now request, made while the countdown
  // is still running (the footer still shows its seconds).
  await expect(footer).toContainText(/submits in/);
  const sentNow = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/send-now"));
  await page.keyboard.press("ControlOrMeta+Enter");
  expect(new URL((await sentNow).url()).pathname).toContain("/send-now");
  await expect.poll(async () => (await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).response).toBe("Postgres");
});

test("the foreground dashboard can cancel an explicit answer to a background question", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "Which database?";
  const filed = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title },
  });
  expect(filed.ok(), await filed.text()).toBe(true);
  const { id } = await filed.json();
  const drawn = page.waitForResponse(r => r.url().endsWith("/api/voice/open-cards") && r.ok() &&
    r.request().postDataJSON().cards.some((card: { id: string }) => card.id === id));
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  await drawn;
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expectContentClearsBorder(inbox);

  const foreground = await page.context().newPage();
  const focused = foreground.waitForResponse(r => r.url().endsWith("/api/voice/open-cards") && r.ok() &&
    r.request().postDataJSON().focused && !r.request().postDataJSON().cards.length);
  await foreground.goto(daemon.baseURL + "/#/fleet");
  await focused;
  await say(daemon, "Steve, answer: Postgres");
  const companion = foreground.getByRole("status").filter({ hasText: "Voice answer" });
  await expect(companion).toContainText("Postgres");
  await expect(companion.getByText(/^≤?\d+s$/)).toBeVisible();
  await expect(companion.getByRole("button", { name: "Submit now" })).toBeVisible();
  await expect(inbox.getByRole("textbox")).toHaveValue("Postgres");
  await captureCard(companion, "answer-background-dashboard");
  await companion.getByRole("button", { name: "Cancel" }).click();
  await expect(inbox.getByRole("textbox")).toBeEmpty();
  await expect(inbox.getByRole("button", { name: "Submit now" })).toHaveCount(0);
  const review = await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json();
  expect(review.status).toBe("pending");
});

test("after voice restarts on the same dashboard, choosing a question opens and focuses it without answering", async ({ dashboard: page, daemon }) => {
  // Enable voice before loading the dashboard under test. A report from the old
  // document could otherwise satisfy initialReport while the new document loads.
  const dashboardUrl = page.url();
  await page.goto("about:blank");
  await setupCards(page, daemon, 10);
  // Keep the feature-flag view at its enabled snapshot. The voice-state frames
  // alone must restart reporting when the daemon drops its dashboard on shutdown.
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        if (String(url) === "/events") this.addEventListener("message", event => {
          if (JSON.parse(event.data).type === "feature_flags") event.stopImmediatePropagation();
        });
      }
    };
  });
  const emptyReport = () => page.waitForResponse(r => r.url().endsWith("/api/voice/open-cards") && r.ok() &&
    r.request().postDataJSON().focused && !r.request().postDataJSON().cards.length);
  const initialReport = emptyReport();
  await page.goto(dashboardUrl);
  const initial = await initialReport;
  const toggleVoice = (enabled: boolean) => page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "voice", enabled },
  });
  await expect(page.locator("button.vi").first()).toBeVisible();
  expect((await toggleVoice(false)).ok()).toBe(true);
  await expect(page.locator("button.vi")).toHaveCount(0);
  const restoredReport = emptyReport();
  expect((await toggleVoice(true)).ok()).toBe(true);
  const restored = await restoredReport;
  expect(restored.request().postDataJSON().windowId).toBe(initial.request().postDataJSON().windowId);
  expect(Number(restored.request().headers()["x-voice-focus-at-us"])).toBeGreaterThan(
    Number(initial.request().headers()["x-voice-focus-at-us"]));
  const session = await runningAgent(page, daemon, "Steve");
  const titles = ["Where should I start?", "When should I stop?"] as const;
  for (const title of titles) {
    const response = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
      data: { kind: "input", env: {}, cwd: session.cwd, title, body: title, ...(title === titles[0] && {
        decisions: [{ id: "q", question: title, allowOther: false, options: [{ id: "one", label: "Build" }, { id: "two", label: "Docs" }] }],
      }) } });
    expect(response.ok(), await response.text()).toBe(true);
  }
  await say(daemon, "Steve, answer");
  const pick = page.getByRole("status").filter({ hasText: "Which question?" });
  await expect(pick.getByRole("button", { name: /Where should I start/ })).toBeVisible();
  await expect(pick.getByRole("button", { name: /Where should I start/ })).toHaveAccessibleDescription("Choose this question for your voice reply");
  await captureCard(pick, "answer-question-picker");
  const report = page.waitForResponse(r => r.url().endsWith("/api/voice/open-cards") && r.ok() &&
    r.request().postDataJSON().cards.some((card: { focused: boolean }) => card.focused));
  await pick.getByRole("button", { name: /When should I stop/ }).click();
  const modal = page.getByRole("dialog", { name: "Review request" });
  await expectContentClearsBorder(modal);
  await report;
  const choiceOnly = modal.locator(".review").filter({ hasText: titles[0] });
  await expect(choiceOnly.locator(".vh-foot")).toHaveText("Say Steve, pick A or Steve, select A. Focus the answer field to dictate your answer.");
  await captureCard(choiceOnly, "answer-choice-only-hint");
  const selected = modal.locator(".review").filter({ hasText: titles[1] });
  await expect(selected).toBeFocused();
  await expect(selected.getByRole("textbox")).toBeEmpty();
  await say(daemon, "reply, tomorrow");
  await expect(selected.getByRole("textbox")).toHaveValue("tomorrow");
  await selected.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(selected.getByRole("textbox")).toBeEmpty();
});

for (const scenario of [
  { title: "manual textarea edits survive a retry while cancellation is delayed", retry: true, withOptions: false },
  { title: "manual Other field edits survive a retry after cancellation fails", retry: true, withOptions: true },
  { title: "the footer identifies the answer sent when manual cancellation misses the deadline", retry: false, withOptions: false },
]) {
  test(scenario.title, async ({ dashboard: page, daemon }) => {
    const { withOptions } = scenario;
    await setupCards(page, daemon, scenario.retry ? 30 : 5);
    const steve = await runningAgent(page, daemon, "Steve");
    const title = "When should I stop?";
    const filed = await page.request.post(daemon.baseURL + "/mcp/reviews", {
      headers: { "x-harness-token": voiceToken(daemon) },
      data: { env: {}, cwd: steve.cwd, kind: "input", title, body: title,
        ...(withOptions && { decisions: [{ id: "q", question: title, allowOther: true,
          options: [{ id: "now", label: "Now" }] }] }) },
    });
    expect(filed.ok(), await filed.text()).toBe(true);
    const { id } = await filed.json();
    const startsClosed = scenario.retry && !withOptions;
    const companion = page.locator(".voice-card").filter({ hasText: "Voice answer" });
    if (startsClosed) {
      await say(daemon, "Steve, answer: tomorrow");
      await expect(companion.getByRole("button", { name: "Submit now" })).toBeVisible();
    }
    const report = page.waitForResponse(r => r.url().endsWith("/api/voice/open-cards") && r.ok() &&
      r.request().postDataJSON().cards.some((card: { id: string }) => card.id === id));
    await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
    const ownerWindow = (await report).request().postDataJSON().windowId as string;
    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expectContentClearsBorder(inbox);
    const card = inbox.locator(".review").filter({ hasText: title });
    const input = card.getByRole("textbox");
    if (startsClosed) await expect(companion).toHaveCount(0);
    else await say(daemon, "reply, tomorrow");
    await expect(input).toHaveValue("tomorrow");

    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let cancelRequests = 0;
    await page.route("**/api/voice/cards/*/cancel", async route => {
      cancelRequests++;
      if (cancelRequests === 1) {
        await hold;
        if (withOptions) return route.fulfill({ status: 503, json: { ok: false } });
      }
      await route.continue();
    });
    try {
      await input.selectText();
      await input.press("ArrowRight");
      await input.pressSequentially(" at noon");
      await expect(input).toHaveValue("tomorrow at noon", { timeout: 1500 });
      await expect.poll(() => cancelRequests).toBe(1);
      const footer = card.getByRole("status").filter({ has: page.getByRole("button", { name: "Submit now" }) });
      await expect(footer.getByText("tomorrow", { exact: true })).toBeVisible();
      await expect(footer).toContainText("Cancellation requested");
      if (withOptions) {
        release();
        await expect(footer).toContainText("Could not cancel");
      }
      await expect(footer).toContainText(/submits in ≤?\d+s/);
      await expect(page.getByRole("button", { name: "Submit now", includeHidden: true })).toHaveCount(1);
      await expect(footer.getByRole("button", { name: "Submit now" })).toBeDisabled();
      const retry = footer.getByRole("button", { name: "Retry cancel" });
      await expect(retry).toBeEnabled();
      if (!scenario.retry) {
        await expect(footer).toHaveCount(0);
        const review = await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json();
        expect(review.response).toBe("tomorrow");
        const late = page.waitForResponse(r => r.url().endsWith("/cancel"));
        release();
        expect((await late).status()).toBe(409);
        return;
      }
      await captureCard(inbox.locator(".inbox-item").filter({ has: page.getByRole("heading", { name: title }) }),
        withOptions ? "manual-cancel-failed" : "manual-cancel-delayed");
      const cancelled = page.waitForResponse(r => r.url().endsWith("/cancel") && r.ok());
      await retry.click();
      const response = await cancelled;
      await expect(footer).toHaveCount(0);
      // A late submit of the original voice answer can no longer reach the review.
      expect((await page.request.post(response.url().replace(/\/cancel$/, "/send-now?windowId=" + encodeURIComponent(ownerWindow)))).status()).toBe(409);
      if (!withOptions) {
        const late = page.waitForResponse(r => r.url() === response.url());
        release();
        expect((await late).status()).toBe(409);
      }
    } finally {
      release();
    }
    await expect(card.getByRole("button", { name: "Submit now" })).toHaveCount(0);
    await expect(input).toHaveValue("tomorrow at noon");
    const review = await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json();
    expect(review.status).toBe("pending");
    expect(cancelRequests).toBe(2);
  });
}

test("a standalone question picker can retry once a dashboard is available", async ({ page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "Which benchmark first?";
  const filed = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title },
  });
  expect(filed.ok(), await filed.text()).toBe(true);
  const { id } = await filed.json();
  expect((await page.request.put(daemon.baseURL + "/api/voice/confirmation", { data: { confirmation: "popover" } })).ok()).toBe(true);
  await page.goto(daemon.baseURL + "/#/voice/popover");
  await say(daemon, "Steve, answer");
  const picker = page.getByRole("status").filter({ hasText: "Which question?" });
  const choose = picker.getByRole("button", { name: title, exact: false });
  await choose.click();
  await expect(picker).toContainText("Focus a dashboard, then choose this question again.");
  await expect(choose).toBeEnabled();
  await captureCard(picker, "inspector-11-standalone-picker-retry");

  const dashboard = await page.context().newPage();
  // Headless pages may both claim focus. Report the state after a standalone click.
  await dashboard.addInitScript(() => Object.defineProperty(document, "hasFocus", { value: () => false }));
  const blurred = dashboard.waitForResponse(r => r.url().endsWith("/api/voice/open-cards") && r.ok() && !r.request().postDataJSON().focused);
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await blurred;
  await choose.click();
  const modal = dashboard.getByRole("dialog", { name: "Review request" });
  await expectContentClearsBorder(modal);
  await expect(modal.getByRole("heading", { name: title })).toBeVisible();
  await expect(modal.getByRole("textbox")).toBeEmpty();
  await expect(picker).toHaveCount(0);
  expect((await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).status).toBe("pending");
});

test("a spoken correction during manual cancellation leaves the draft visible and cancels the corrected answer", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 30);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "When should the build start?";
  const filed = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { env: {}, cwd: steve.cwd, kind: "input", title, body: title,
      decisions: [{ id: "when", question: title, allowOther: true, options: [{ id: "now", label: "Now" }] }] },
  });
  expect(filed.ok()).toBe(true);
  const { id } = await filed.json();
  const reported = page.waitForResponse(r => r.url().endsWith("/api/voice/open-cards") && r.ok() &&
    r.request().postDataJSON().cards.some((c: { id: string }) => c.id === id));
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expectContentClearsBorder(inbox);
  const card = inbox.locator(".review").filter({ hasText: title });
  const input = card.getByRole("textbox");
  await reported;
  await say(daemon, "reply, tomorrow", { id: "before-manual-edit" });
  await expect(input).toHaveValue("tomorrow");
  const first = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  let requests = 0;
  await page.route("**/api/voice/cards/*/cancel", async route => {
    await (++requests === 1 ? first.promise : retry.promise);
    await route.continue();
  });
  try {
    await input.fill("after lunch");
    await input.blur();
    await expect.poll(() => requests).toBe(1);
    await say(daemon, "no, A", { id: "correction-during-edit" });
    const footer = card.getByRole("status").filter({ hasText: "A · Now" });
    await expect(footer.getByRole("button", { name: "Submit now" })).toBeDisabled();
    await expect(input).toHaveValue("after lunch");
    await expect(card.getByRole("radio", { name: /Now/ })).not.toBeChecked();
    await expect.poll(() => requests).toBe(2);
    await captureCard(inbox.locator(".inbox-item").filter({ has: page.getByRole("heading", { name: title }) }), "manual-draft-during-correction-r23");
    const accepted = page.waitForResponse(r => r.url().endsWith("/cancel") && r.ok());
    first.resolve();
    await accepted;
    await expect(footer).toHaveCount(0);
    await expect(input).toHaveValue("after lunch");
    expect((await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).status).toBe("pending");
  } finally {
    first.resolve();
    retry.resolve();
  }
});

test("a fresh spoken answer survives the previous draft’s delayed cancellation", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 30);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "When should the build start?";
  const filed = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { env: {}, cwd: steve.cwd, kind: "input", title, body: title },
  });
  expect(filed.ok()).toBe(true);
  const { id } = await filed.json();
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expectContentClearsBorder(inbox);
  const card = inbox.locator(".review").filter({ hasText: title });
  const input = card.getByRole("textbox");
  await say(daemon, "Steve, answer: tomorrow", { id: "first-dictation" });
  await expect(input).toHaveValue("tomorrow");
  const release = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  await page.route("**/api/voice/cards/first-dictation/cancel", async route => {
    requested.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await input.fill("after lunch");
    await input.blur();
    await requested.promise;
    await say(daemon, "Steve, answer: tonight", { id: "fresh-dictation" });
    await expect(input).toHaveValue("tonight");
    const stale = page.waitForResponse(r => r.url().endsWith("/first-dictation/cancel"));
    release.resolve();
    expect((await stale).status()).toBe(409);
    const submitted = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/fresh-dictation/send-now"));
    await card.getByRole("button", { name: "Submit now" }).click();
    expect((await submitted).ok()).toBe(true);
    await expect.poll(async () => (await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).response).toBe("tonight");
  } finally {
    release.resolve();
  }
});

test("selecting an option during voice dictation preserves the operator's parked Other text", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "When should we run it?";
  const filed = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) }, data: { env: {}, cwd: steve.cwd, kind: "input", title, body: title,
      decisions: [{ id: "when", question: title, allowOther: true, options: [{ id: "now", label: "Now" }] }] },
  });
  expect(filed.ok()).toBe(true);
  const { id } = await filed.json();
  const report = page.waitForResponse(r => r.ok() && r.url().endsWith("/api/voice/open-cards") &&
    r.request().postDataJSON().cards.some((c: { id: string }) => c.id === id));
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  await report;
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expectContentClearsBorder(inbox);
  const other = inbox.getByRole("textbox").first();
  await other.fill("after lunch");
  await other.blur();
  await say(daemon, "reply, tomorrow");
  await expect(other).toHaveValue("tomorrow");
  await inbox.getByRole("radio", { name: /Now/ }).check();
  await expect(inbox.getByRole("button", { name: "Submit now" })).toHaveCount(0);
  await expect(other).toHaveValue("after lunch");
});
