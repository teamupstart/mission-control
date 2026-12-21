import { expect, test } from "../fixtures/test.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { say, sayAccepted, voiceToken } from "../fixtures/voice.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { Page } from "@playwright/test";
import { DASHBOARD_REQUEST_HEADERS } from "../fixtures/dashboard-request.ts";

async function enableCardFill(page: Page, daemon: DaemonHandle, seconds: number) {
  await setupCards(page, daemon, seconds);
  expect((await page.request.put(daemon.baseURL + "/api/feature-flags", { data: {
    kind: "flag", id: "voice-card-fill", enabled: true,
  } })).ok()).toBe(true);
}

async function openInbox(page: Page, id: string) {
  const reported = page.waitForResponse(r => r.url().endsWith("/api/voice/open-cards") && r.ok() &&
    r.request().postDataJSON().cards.some((c: { id: string }) => c.id === id));
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  await reported;
  const dialog = page.getByRole("dialog", { name: "Attention inbox" });
  await expectContentClearsBorder(dialog);
  return dialog;
}

test("with card fill on, unnamed speech fills and submits the focused plan, and a call sign sends a message instead", async ({ dashboard: page, daemon }) => {
  await enableCardFill(page, daemon, 1);
  const steve = await runningAgent(page, daemon, "Steve");
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "plan-decisions", env: {}, cwd: steve.cwd, title: "Spoken verbs plan", body: "Choose the verbs.", decisions: [
      { id: "verbs", question: "Which verbs choose an option?", multiSelect: true, options: ["pick", "choose", "select"].map(label => ({ id: label, label })) },
      { id: "fallback", question: "With no open question?", options: [{ id: "a", label: "Send as a message" }, { id: "b", label: "Show a notice" }] },
    ] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const plan = (await posted.json()).id as string;
  const dialog = await openInbox(page, plan);
  const card = dialog.locator(".review-plan-decisions");
  const hint = card.locator(".vh-foot");
  await expect(hint.locator("q")).toHaveText(["first A, second B", "first A C"]);
  await expect(hint).toContainText("A call sign starts a message.");
  await expect(hint).not.toContainText("Steve");
  await hint.scrollIntoViewIfNeeded();
  await captureCard(hint, "card-fill-plan-hint");

  await say(daemon, "Yeah. First one A C, second A");
  await expect(card.getByRole("checkbox", { name: /pick/ })).toBeChecked();
  await expect(card.getByRole("checkbox", { name: /choose/ })).not.toBeChecked();
  await expect(card.getByRole("checkbox", { name: /select/ })).toBeChecked();
  await expect(card.getByRole("radio", { name: /Send as a message/ })).toBeChecked();
  await expect(hint).toContainText("All 2 answered. Say submit, or click Submit.");

  // A call sign starts a message even with the plan focused: it neither fills nor submits.
  await say(daemon, "Steve, submit");
  await expect.poll(async () => {
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json();
    return entries.find((e: { text: string }) => e.text === "Steve, submit")?.matchedName;
  }).toBe("Steve");
  expect((await (await page.request.get(daemon.baseURL + "/api/reviews/" + plan)).json()).status).toBe("pending");

  const saved = page.waitForResponse(r => r.url().endsWith(`/api/reviews/${plan}/resolve`));
  await say(daemon, "submit");
  expect((await saved).ok()).toBe(true);
  const review = await (await page.request.get(daemon.baseURL + "/api/reviews/" + plan)).json();
  expect(review.status).toBe("answered");
  expect(review.selections.map((s: { selected: string[] }) => s.selected)).toEqual([["pick", "select"], ["a"]]);
});

test("with card fill on, unnamed speech answers the focused question after a stray leading sound", async ({ dashboard: page, daemon }) => {
  await enableCardFill(page, daemon, 1);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "SQLite or Postgres for the cache?";
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title, decisions: [{ id: "q", question: title, allowOther: true,
      options: [{ id: "sqlite", label: "SQLite" }, { id: "postgres", label: "Postgres" }] }] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const id = (await posted.json()).id as string;
  const dialog = await openInbox(page, id);
  const card = dialog.locator(".review").filter({ has: page.getByRole("heading", { name: title }) });
  const hint = card.locator(".vh-foot");
  await expect(hint).toContainText("Say pick A or select A.");
  await expect(hint).toContainText("Focus the answer field to dictate your answer.");
  await expect(hint).not.toContainText("Steve");
  await captureCard(card, "card-fill-question-hint");

  await say(daemon, "S select A");
  await expect(card.getByRole("radio", { name: /SQLite/ })).toBeChecked();
  await expect.poll(async () => (await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).status).toBe("answered");
  const review = await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json();
  expect(review.selections[0].selected).toEqual(["sqlite"]);
});

test("the Other hint leads to direct dictation without selecting an option or starting submission", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "Which platforms should we test?";
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title, decisions: [
      { id: "q", question: title, multiSelect: true, allowOther: true,
        options: [{ id: "mac", label: "macOS" }, { id: "linux", label: "Linux" }] },
    ] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const id = (await posted.json()).id as string;
  const card = (await openInbox(page, id)).locator(".review-input");
  const hint = card.locator(".vh-foot");
  await expect(hint).toContainText("Say Steve, my answer is A B to choose macOS and Linux.");
  await expect(hint).toContainText("Focus the answer field to dictate your answer.");
  const other = card.getByRole("textbox");
  await other.focus();
  await say(daemon, "Windows on ARM");
  await expect(other).toHaveValue("Windows on ARM");
  await expect(card.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Submit now" })).toHaveCount(0);
  await expect(hint).toBeVisible();
  expect((await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).status).toBe("pending");
  await captureCard(card, "quiet-other-dictation");
});

test("with card fill off, unnamed speech still leaves a real agent's focused question alone", async ({ dashboard: page, daemon }) => {
  // Only a voice practice agent's question takes the option alone without the preview.
  await setupCards(page, daemon, 1);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "Red or blue for the banner?";
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title, decisions: [{ id: "q", question: title,
      options: [{ id: "red", label: "Red" }, { id: "blue", label: "Blue" }] }] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const id = (await posted.json()).id as string;
  const dialog = await openInbox(page, id);
  const card = dialog.locator(".review").filter({ has: page.getByRole("heading", { name: title }) });
  await expect(card.locator(".vh-foot")).toContainText("Steve");
  await say(daemon, "option B");
  await expect.poll(async () => {
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json();
    return entries.find((e: { text: string }) => e.text === "option B")?.outcome;
  }).toBe("ignored");
  await expect(card.getByRole("radio", { name: /Blue/ })).not.toBeChecked();
  expect((await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).status).toBe("pending");
});

test("a named checkbox command stays a message beside a radio question", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "Which color for the banner?";
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title, decisions: [{ id: "q", question: title, allowOther: true,
      options: [{ id: "red", label: "Red" }, { id: "blue", label: "Blue" }] }] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const id = (await posted.json()).id as string;
  const dialog = await openInbox(page, id);

  await sayAccepted(daemon, "Steve, select A B");
  const message = page.getByRole("status").filter({ hasText: "select A B" });
  await expect(message.getByRole("button", { name: "Send now" })).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /Red/ })).not.toBeChecked();
  await expect(dialog.getByRole("radio", { name: /Blue/ })).not.toBeChecked();
  await expect(dialog.getByRole("textbox", { name: /^Your answer/ })).toHaveValue("");
  await captureCard(page, "radio-question-letter-list-message");
  await message.getByRole("button", { name: "Send now" }).click();
  await expect(page.getByText("Held for Steve")).toBeVisible();
  expect((await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).status).toBe("pending");
});

test("a named checkbox answer stays an answer when the question closes during transcription", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "Which checks should run?";
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title, decisions: [{ id: "checks", question: title,
      multiSelect: true, options: [{ id: "build", label: "Build" }, { id: "lint", label: "Lint" }] }] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const id = (await posted.json()).id as string;
  const dialog = await openInbox(page, id);

  const capturedAt = Date.now();
  const closed = await page.request.post(`${daemon.baseURL}/api/reviews/${id}/resolve`, { data: { action: "dismiss" }, headers: DASHBOARD_REQUEST_HEADERS });
  expect(closed.ok(), await closed.text()).toBe(true);
  await expect(dialog.getByRole("heading", { name: title })).toHaveCount(0);
  await sayAccepted(daemon, "Steve, select A B", { capturedAt });
  await expect(page.getByText("Steve has no open questions", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send now" })).toHaveCount(0);
  await captureCard(page, "checkbox-question-closed-during-transcription");
});

test("spoken select commands fill checkbox questions without dictating into Other", async ({ dashboard: page, daemon }) => {
  await enableCardFill(page, daemon, 30);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "Which checks should run?";
  const options = ["Build", "Lint", "Typecheck", "Smoke"];
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title, decisions: [{ id: "checks", question: title,
      multiSelect: true, allowOther: true, options: options.map(label => ({ id: label, label })) }] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const id = (await posted.json()).id as string;
  const dialog = await openInbox(page, id);
  const card = dialog.locator(".review-input");
  const other = card.getByRole("textbox");

  for (const [command, selected, screenshot] of [
    ["select A", ["Build"], ""],
    ["select A B C D", options, "checkbox-question-all"],
    ["select B and D", ["Lint", "Smoke"], "checkbox-question-subset"],
  ] satisfies [string, string[], string][]) {
    await test.step(command, async () => {
      await sayAccepted(daemon, command);
      for (const label of options) {
        await expect(card.getByRole("checkbox", { name: new RegExp(label) })).toBeChecked({ checked: selected.includes(label) });
      }
      await expect(other).toHaveValue("");
      await expect(card.getByRole("button", { name: "Submit now" })).toBeEnabled();
      if (screenshot) await captureCard(card, screenshot);
    });
  }

  await card.getByRole("button", { name: "Submit now" }).click();
  await expect.poll(async () => (await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).selections).toEqual([
    { decisionId: "checks", selected: ["Lint", "Smoke"], other: null },
  ]);
});

test("a two-option checkbox hint names only its options, and saying it ticks both", async ({ dashboard: page, daemon }) => {
  await enableCardFill(page, daemon, 1);
  const steve = await runningAgent(page, daemon, "Steve");
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "plan-decisions", env: {}, cwd: steve.cwd, title: "Two targets plan", body: "Choose targets.", decisions: [
      { id: "targets", question: "Which targets?", multiSelect: true, options: ["macOS", "Linux"].map(label => ({ id: label, label })) },
    ] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const plan = (await posted.json()).id as string;
  const card = (await openInbox(page, plan)).locator(".review-plan-decisions");
  const hint = card.locator(".vh-foot");
  await expect(hint.locator("q")).toHaveText(["first A", "first A B"]);
  await expect(hint).not.toContainText("A C");
  await say(daemon, "first A B");
  await expect(card.getByRole("checkbox", { name: /macOS/ })).toBeChecked();
  await expect(card.getByRole("checkbox", { name: /Linux/ })).toBeChecked();
});

test("a choice phrase without a position fills a one-decision plan, and Settings says submit sends the plan", async ({ dashboard: page, daemon }) => {
  await enableCardFill(page, daemon, 1);
  const steve = await runningAgent(page, daemon, "Steve");
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "plan-decisions", env: {}, cwd: steve.cwd, title: "Cache store plan", body: "Choose the store.", decisions: [
      { id: "store", question: "Which store?", options: [{ id: "sqlite", label: "SQLite" }, { id: "redis", label: "Redis" }] },
    ] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const plan = (await posted.json()).id as string;
  const card = (await openInbox(page, plan)).locator(".review-plan-decisions");
  await say(daemon, "option B");
  await expect(card.getByRole("radio", { name: /Redis/ })).toBeChecked();
  await say(daemon, "pick A");
  await expect(card.getByRole("radio", { name: /SQLite/ })).toBeChecked();
  expect((await (await page.request.get(daemon.baseURL + "/api/reviews/" + plan)).json()).status).toBe("pending");

  await page.keyboard.press("Escape");
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const row = page.locator("li, [data-anchor]").filter({ hasText: "Voice card fill without a name" }).last();
  await expect(row).toContainText("\"submit\" sends a focused plan");
  await expect(row).not.toContainText("or \"submit\" fills");
});

test("quiet plan footer demonstrates three positions and a checkbox pair, then guides submission", async ({ dashboard: page, daemon }) => {
  await enableCardFill(page, daemon, 4);
  const steve = await runningAgent(page, daemon, "Steve");
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "plan-decisions", env: {}, cwd: steve.cwd, title: "Release digest", body: "Choose the digest settings.",
      decisions: [
        { id: "frequency", question: "How often should it run?", options: [{ id: "day", label: "Daily" }, { id: "week", label: "Weekly" }] },
        { id: "sections", question: "Which sections should it include?", multiSelect: true,
          options: ["Highlights", "New features", "Fixes"].map(label => ({ id: label, label })) },
        { id: "delivery", question: "Where should it go?", options: [{ id: "email", label: "Email" }, { id: "inbox", label: "Inbox" }] },
      ] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const plan = (await posted.json()).id;
  await page.setViewportSize({ width: 1280, height: 1600 });
  const card = (await openInbox(page, plan)).locator(".review-plan-decisions");
  const hint = card.locator(".decisions-actions + .vh-foot");
  await expect(hint).toHaveCSS("border-top-style", "dashed");
  await expect(hint.locator("q")).toHaveText(["first A, second C, third B", "second A C"]);
  await expect(hint).toContainText("For Highlights and Fixes, say second A C.");
  await expect(hint).not.toContainText("own words");
  await captureCard(card, "quiet-plan");
  await page.setViewportSize({ width: 560, height: 950 });
  await hint.scrollIntoViewIfNeeded();
  expect(await hint.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const [all, pair] = await hint.locator("q").allTextContents();
  await say(daemon, all!);
  await expect(card.getByRole("radio", { name: /Daily/ })).toBeChecked();
  await expect(card.getByRole("checkbox", { name: /Fixes/ })).toBeChecked();
  await expect(card.getByRole("radio", { name: /Inbox/ })).toBeChecked();
  await expect(hint).toContainText("All three answered. Say submit");
  await say(daemon, pair!);
  await expect(card.getByRole("checkbox", { name: /Highlights/ })).toBeChecked();
  await expect(card.getByRole("checkbox", { name: /New features/ })).not.toBeChecked();
  await expect(card.getByRole("checkbox", { name: /Fixes/ })).toBeChecked();
  expect((await (await page.request.get(daemon.baseURL + "/api/reviews/" + plan)).json()).status).toBe("pending");
});

test("quiet checkbox question footer follows the voice flags and speaks a list without a choice verb", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "Which platforms should we test?";
  const posted = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title, decisions: [
      { id: "q", question: title, multiSelect: true, options: ["macOS", "Windows", "Linux"].map(label => ({ id: label, label })) },
    ] } });
  expect(posted.ok(), await posted.text()).toBe(true);
  const card = (await openInbox(page, (await posted.json()).id)).locator(".review-input");
  const hint = card.locator(".decisions + .vh-foot");
  await expect(hint).toContainText("Say Steve, my answer is A C to choose macOS and Linux.");
  await expect(hint).not.toContainText("A call sign starts a message.");
  await captureCard(card, "quiet-checkbox-named");
  await say(daemon, await hint.locator("q").innerText());
  await expect(card.getByRole("checkbox", { name: /macOS/ })).toBeChecked();
  await expect(card.getByRole("checkbox", { name: /Linux/ })).toBeChecked();
  await expect(hint).toHaveCount(0);
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  const setFlag = async (id: string, enabled: boolean) => {
    expect((await page.request.put(daemon.baseURL + "/api/feature-flags", { data: { kind: "flag", id, enabled } })).ok()).toBe(true);
  };
  await setFlag("voice-card-fill", true);
  await expect(hint.locator("q")).toHaveText("A C");
  await expect(hint).toContainText("A call sign starts a message.");
  await page.setViewportSize({ width: 560, height: 950 });
  await expect(hint).toBeVisible();
  expect(await hint.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await captureCard(card, "quiet-checkbox");
  await say(daemon, "A C");
  await expect(card.getByRole("checkbox", { name: /macOS/ })).toBeChecked();
  await expect(card.getByRole("checkbox", { name: /Windows/ })).not.toBeChecked();
  await expect(card.getByRole("checkbox", { name: /Linux/ })).toBeChecked();
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(hint).toBeVisible();
  await setFlag("voice", false);
  await expect(card).toBeVisible();
  await expect(card.locator(".vh-foot, .av-key")).toHaveCount(0);
});
