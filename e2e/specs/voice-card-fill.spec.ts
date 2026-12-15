import { expect, test } from "../fixtures/test.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { say, sayAccepted, voiceToken } from "../fixtures/voice.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { Page } from "@playwright/test";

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
  await expect(hint).toContainText("Say first one A C, second one A, or answer in your own words, to fill it in.");
  await expect(hint).toContainText("Starting with a call sign sends a message instead.");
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
  await expect(hint).toContainText("Say option B or your answer in your own words.");
  await expect(hint).not.toContainText("Steve");
  await captureCard(card, "card-fill-question-hint");

  await say(daemon, "S option B");
  await expect(card.getByRole("radio", { name: /Postgres/ })).toBeChecked();
  await expect.poll(async () => (await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).status).toBe("answered");
  const review = await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json();
  expect(review.selections[0].selected).toEqual(["postgres"]);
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
  await expect(dialog.getByRole("textbox", { name: /Other answer or context/ })).toHaveValue("");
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
  const closed = await page.request.post(`${daemon.baseURL}/api/reviews/${id}/resolve`, { data: { action: "dismiss" } });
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
  const other = card.getByRole("textbox", { name: /Other answer or context/ });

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
  await expect(hint).toContainText("Say first one A B, or answer in your own words, to fill it in.");
  await expect(hint).not.toContainText("A C");
  await say(daemon, "first one A B");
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
