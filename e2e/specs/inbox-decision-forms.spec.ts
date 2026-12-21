import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { api, finalBundle } from "../fixtures/final-bundle.ts";
import { setupCards } from "../fixtures/voice-cards.ts";
import { beListener, sayAccepted, transcriptSample } from "../fixtures/voice.ts";

/**
 * Covers the redesigned Inbox request_input and plan-decisions forms (Option A):
 * - Every individual plan decision and request_input choice permits a direct free-form answer
 *   via a roomy multiline textarea (no small single-line Other input or duplicate Note box).
 * - Clear role labels/badges, Clear choice, answer preservation across selection changes,
 *   single- and multi-select, recommendations, optional context, validation, and keyboard submit.
 * - Free-text-only request_input renders a roomy full-width textarea with action buttons below it.
 * - Live voice transcription remains visible above the Inbox (both centered capsule and corner card)
 *   in the bottom gutter while Inbox reserves clearance so no essential controls are obscured.
 */

const TASK = "refine inbox decision forms";

async function capture(target: Page | Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const only = process.env.MC_E2E_EVIDENCE_ONLY;
  if (only && only !== name) return;
  const dir = artifactsDir("inbox-decision-forms");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, `${name}.png`) });
}

function token(daemon: DaemonHandle): string {
  return readFileSync(join(daemon.home, "token"), "utf8").trim();
}

async function setDirectAnswersFlag(daemon: DaemonHandle, enabled: boolean): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "inbox-direct-answers", enabled }),
  });
  expect(res.ok, await res.text()).toBe(true);
}

async function dispatch(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(TASK);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row")).toHaveCount(1);
}

async function ask(daemon: DaemonHandle, body: Record<string, unknown>): Promise<string> {
  let cwd: string | null = null;
  await expect
    .poll(async () => {
      const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{ cwd: string | null }>;
      cwd = sessions[0]?.cwd ?? null;
      return cwd;
    })
    .toBeTruthy();
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, cwd, ...body }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function agentResult(
  daemon: DaemonHandle,
  id: string,
): Promise<{ status: string; response: string | null; selections: Array<Record<string, unknown>> | null }> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews/${id}/wait`, {
    headers: { "x-harness-token": token(daemon) },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    status: string;
    response: string | null;
    selections: Array<Record<string, unknown>> | null;
  };
}

async function openInbox(page: Page): Promise<Locator> {
  const chip = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(chip).toBeVisible();
  await chip.click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toBeVisible();
  await expectContentClearsBorder(inbox);
  return inbox;
}

test("Direct decision answers defaults on under Advanced and toggles live across windows while preserving typed drafts", async ({
  dashboard,
  daemon,
  context,
}) => {
  await dispatch(dashboard, daemon);
  await ask(daemon, {
    kind: "plan-decisions",
    title: "Flagged rollout plan",
    body: "## Plan\n\nCheck flag gating.",
    decisions: [
      {
        id: "flag",
        question: "Ship behind a feature flag?",
        allowOther: false,
        options: [
          { id: "yes", label: "Yes, preview first" },
          { id: "no", label: "No, ship directly" },
        ],
      },
    ],
  });
  await ask(daemon, {
    kind: "input",
    title: "Release note summary?",
    body: "Release note summary?",
  });

  // Default-on: plan decision with allowOther: false already renders the unified multiline
  // textarea (Option A), and typing into it enables Submit directly without selecting an option.
  const inbox = await openInbox(dashboard);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });

  await list.getByRole("option", { name: /Flagged rollout plan/ }).click();
  const directBox = pane.getByRole("textbox", {
    name: "Your answer: Ship behind a feature flag?",
  });
  await expect(directBox).toBeVisible();
  await directBox.fill("Enable for internal workspaces first.");
  await expect(pane.getByRole("button", { name: "Submit" })).toBeEnabled();

  // Free-text request_input renders the stacked 4-row composer by default.
  await list.getByRole("option", { name: /Release note summary\?/ }).click();
  await expect(pane.locator(".review-input-composer textarea.answer-box")).toHaveAttribute("rows", "4");

  // Open a second window on Settings > Feature flags, filter for Direct decision answers (opens Advanced), and toggle OFF.
  const settingsPage = await context.newPage();
  await settingsPage.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await settingsPage.getByRole("textbox", { name: "Filter feature flags" }).fill("Direct decision answers");
  const flagOff = settingsPage.getByRole("button", { name: "Direct decision answers: off" });
  const flagOn = settingsPage.getByRole("button", { name: "Direct decision answers: on" });
  await expect(flagOn).toHaveAttribute("aria-pressed", "true");
  await flagOn.click();
  await expect(flagOff).toHaveAttribute("aria-pressed", "false");

  // Without reloading the first window, the open Inbox reverts live to the inline 2-row box and legacy Note box.
  await expect(pane.locator(".review-input-composer")).toHaveCount(0);
  await expect(pane.locator(".review-actions textarea.answer-box")).toHaveAttribute("rows", "2");

  await list.getByRole("option", { name: /Flagged rollout plan/ }).click();
  await expect(pane.locator(".decision-freeform")).toHaveCount(0);
  await expect(pane.locator("textarea.decision-other")).toHaveCount(0);
  const legacyNote = pane.getByRole("textbox", {
    name: "Note to the agent: Ship behind a feature flag?",
  });
  await expect(legacyNote).toBeVisible();
  await expect(pane.getByRole("button", { name: "Submit" })).toBeDisabled();

  // Toggle back ON in the second window: the open Inbox upgrades live and preserves the typed direct-answer draft.
  await flagOff.click();
  await expect(flagOn).toHaveAttribute("aria-pressed", "true");
  await expect(directBox).toBeVisible();
  await expect(directBox).toHaveValue("Enable for internal workspaces first.");
  await expect(pane.getByRole("button", { name: "Submit" })).toBeEnabled();
  await settingsPage.close();
});

test("every individual plan decision allows direct multiline free-form answers, Clear choice, and preserved text", async ({
  dashboard,
  daemon,
}) => {
  await setDirectAnswersFlag(daemon, true);
  await dispatch(dashboard, daemon);
  const id = await ask(daemon, {
    kind: "plan-decisions",
    title: "Zero-downtime rollout decisions",
    body: "## Rollout plan\n\nChoose migration, alerting, and rollout posture before shipping.",
    decisions: [
      {
        id: "migration",
        question: "How should legacy tokens be migrated?",
        options: [
          {
            id: "dual",
            label: "Lazy dual-read on login",
            detail: "Zero downtime; keeps old table for 30 days.",
            recommended: true,
          },
          { id: "backfill", label: "Offline backfill script", detail: "Clean cutover; requires maintenance window." },
        ],
      },
      {
        id: "alerts",
        question: "Which alert channels should fire on rollback?",
        multiSelect: true,
        options: [
          { id: "slack", label: "Slack #ops-alerts" },
          { id: "pagerduty", label: "PagerDuty high-urgency" },
        ],
      },
      {
        id: "flag",
        question: "Ship behind a preview feature flag?",
        allowOther: false,
        options: [
          { id: "yes", label: "Yes, opt-in preview flag" },
          { id: "no", label: "No, enable by default" },
        ],
      },
    ],
  });

  const inbox = await openInbox(dashboard);
  const submit = inbox.getByRole("button", { name: "Submit" });
  await expect(submit).toBeDisabled();

  // Every decision gets one roomy multiline textarea, never a single-line input or duplicate note box.
  await expect(inbox.locator("input.decision-other")).toHaveCount(0);
  await expect(inbox.locator("textarea.decision-note")).toHaveCount(0);
  await expect(inbox.locator("textarea.decision-other")).toHaveCount(3);
  for (const box of await inbox.locator("textarea.decision-other").all()) {
    const rect = (await box.boundingBox())!;
    expect(rect.height).toBeGreaterThanOrEqual(68);
  }

  // Decision 1: type direct answer -> pick recommended option -> Clear choice preserves text -> re-pick option.
  const d1 = inbox.getByRole("group", { name: "How should legacy tokens be migrated?" });
  const d1Box = d1.getByRole("textbox", { name: "Your answer: How should legacy tokens be migrated?" });
  await d1Box.fill("Log a metric on every upgraded token\nso we can drop the old table safely.");
  await expect(d1.getByText("Answers directly", { exact: true })).toBeVisible();
  await expect(submit).toBeDisabled();

  const recommended = d1.getByRole("radio", { name: /Lazy dual-read on login/ });
  await expect(recommended).toHaveAccessibleName(/recommended/i);
  await recommended.check();
  await expect(d1.getByText("With your choice", { exact: true })).toBeVisible();
  const d1Context = d1.getByRole("textbox", { name: "Optional context: How should legacy tokens be migrated?" });
  await expect(d1Context).toHaveValue("Log a metric on every upgraded token\nso we can drop the old table safely.");

  // Clear choice removes the radio selection while preserving the typed multiline text.
  await d1.getByRole("button", { name: /^Clear choice/ }).click();
  await expect(recommended).not.toBeChecked();
  await expect(d1.getByRole("textbox", { name: "Your answer: How should legacy tokens be migrated?" })).toHaveValue(
    "Log a metric on every upgraded token\nso we can drop the old table safely.",
  );
  await recommended.check();
  await capture(inbox, "plan-decisions-option-with-context");

  // Decision 2 (multi-select): pick both checkboxes, type text, then Clear choices to remove
  // both selections while preserving the text as a direct free-form answer.
  const d2 = inbox.getByRole("group", { name: "Which alert channels should fire on rollback?" });
  const slack = d2.getByRole("checkbox", { name: /Slack #ops-alerts/ });
  const pagerduty = d2.getByRole("checkbox", { name: /PagerDuty high-urgency/ });
  await slack.check();
  await pagerduty.check();
  await expect(d2.getByText("With 2 choices", { exact: true })).toBeVisible();
  await d2
    .getByRole("textbox", { name: "Optional context: Which alert channels should fire on rollback?" })
    .fill("Post to #release-watch during staging, then PagerDuty low-urgency after canary.");
  await d2.getByRole("button", { name: /^Clear choices/ }).click();
  await expect(slack).not.toBeChecked();
  await expect(pagerduty).not.toBeChecked();
  await expect(d2.getByText("Answers directly", { exact: true })).toBeVisible();
  await expect(
    d2.getByRole("textbox", { name: "Your answer: Which alert channels should fire on rollback?" }),
  ).toHaveValue("Post to #release-watch during staging, then PagerDuty low-urgency after canary.");
  await expect(submit).toBeDisabled();

  // Decision 3 (explicitly created with allowOther: false): rejects whitespace-only text,
  // then permits direct free-form text alone.
  const d3 = inbox.getByRole("group", { name: "Ship behind a preview feature flag?" });
  const d3Box = d3.getByRole("textbox", { name: "Your answer: Ship behind a preview feature flag?" });
  await d3Box.fill("   \n  \t  ");
  await expect(submit).toBeDisabled();
  await d3Box.press("Meta+Enter");
  await expect(inbox).toBeVisible();
  const pendingCheck = (await (await fetch(`${daemon.baseURL}/api/reviews/${id}`)).json()) as { status: string };
  expect(pendingCheck.status).toBe("pending");

  await d3Box.fill("Enable by default for internal workspaces first.");
  await expect(d3.getByText("Answers directly", { exact: true })).toBeVisible();
  await expect(submit).toBeEnabled();

  // Select Chat about it, then activate Clear choice via keyboard to exit chat while
  // preserving the direct text answer and keeping keyboard focus on this decision's textarea.
  const d3Chat = d3.getByRole("radio", { name: "Chat about it" });
  await d3Chat.check();
  await expect(d3.getByText("For chat", { exact: true })).toBeVisible();
  await expect(
    d3.getByRole("textbox", { name: "What to discuss in chat: Ship behind a preview feature flag?" }),
  ).toHaveValue("Enable by default for internal workspaces first.");
  const d3Clear = d3.getByRole("button", { name: /^Clear choice/ });
  await d3Clear.focus();
  await expect(d3Clear).toBeFocused();
  await d3Clear.press("Enter");
  await expect(d3Chat).not.toBeChecked();
  await expect(d3.getByText("Answers directly", { exact: true })).toBeVisible();
  await expect(d3Box).toHaveValue("Enable by default for internal workspaces first.");
  await expect(d3Box).toBeFocused();
  await expect(submit).toBeEnabled();

  await capture(inbox, "plan-decisions-unified-freeform");

  // Keyboard submit with Cmd+Enter from the focused textarea submits the whole form.
  await d3Box.press("Meta+Enter");
  await expect(inbox).toBeHidden();

  const result = await agentResult(daemon, id);
  expect(result.status).toBe("answered");
  expect(result.selections).toEqual([
    {
      decisionId: "migration",
      selected: ["dual"],
      other: null,
      note: "Log a metric on every upgraded token\nso we can drop the old table safely.",
    },
    {
      decisionId: "alerts",
      selected: [],
      other: "Post to #release-watch during staging, then PagerDuty low-urgency after canary.",
    },
    {
      decisionId: "flag",
      selected: [],
      other: "Enable by default for internal workspaces first.",
    },
  ]);
  expect(result.response).toContain("→ Lazy dual-read on login\n  Note: Log a metric on every upgraded token");
  expect(result.response).toContain("Other: Post to #release-watch during staging");
  expect(result.response).toContain("Other: Enable by default for internal workspaces first.");
});

test("free-text-only request_input gives the textarea room and puts action buttons below it", async ({
  dashboard,
  daemon,
}) => {
  await setDirectAnswersFlag(daemon, true);
  await dispatch(dashboard, daemon);
  const question = "What headline should lead the changelog?";
  const id = await ask(daemon, {
    kind: "input",
    title: question,
    body: `${question}\n\nHighlight the Inbox form redesign and live voice improvements.`,
  });

  const inbox = await openInbox(dashboard);
  const textarea = inbox.getByRole("textbox", { name: "Your answer" });
  await expect(textarea).toBeVisible();
  const sendButton = inbox.getByRole("button", { name: "Send answer" });
  const chatButton = inbox.getByRole("button", { name: "Chat about it" });
  const dismissButton = inbox.locator(".review-input-actions").getByRole("button", { name: "Dismiss" });
  await expect(sendButton).toBeDisabled();

  const textBox = (await textarea.boundingBox())!;
  const reviewBox = (await inbox.locator(".review-input").boundingBox())!;
  expect(textBox.height, "free-text textarea has generous multiline height").toBeGreaterThanOrEqual(88);
  expect(textBox.width, "free-text textarea spans the full review width").toBeGreaterThanOrEqual(reviewBox.width * 0.85);

  for (const [name, button] of [
    ["Dismiss", dismissButton],
    ["Chat about it", chatButton],
    ["Send answer", sendButton],
  ] as const) {
    const btnBox = (await button.boundingBox())!;
    expect(btnBox.y, `${name} sits below the textarea, not alongside it`).toBeGreaterThanOrEqual(
      textBox.y + textBox.height - 1,
    );
  }

  await textarea.fill("Faster Inbox decisions with direct free-form answers\n\nIncludes live voice above Inbox.");
  await expect(sendButton).toBeEnabled();
  await capture(inbox, "free-text-request-input-stacked");

  await sendButton.click();
  await expect(inbox).toBeHidden();

  const result = await agentResult(daemon, id);
  expect(result.status).toBe("answered");
  expect(result.response).toBe("Faster Inbox decisions with direct free-form answers\n\nIncludes live voice above Inbox.");
});

test("only the dashboard answers a card: a session's shell posting to the resolve route is refused", async ({
  dashboard,
  daemon,
}) => {
  await setDirectAnswersFlag(daemon, true);
  await dispatch(dashboard, daemon);
  const question = "Which release branch should this ship on?";
  const id = await ask(daemon, { kind: "input", title: question, body: question });
  const inbox = await openInbox(dashboard);
  await expect(inbox.getByText(question).first()).toBeVisible();

  // What a session's shell can send: a bare local request, the machine token, a Foreman label.
  const post = (headers: Record<string, string>, body: Record<string, unknown>) =>
    fetch(`${daemon.baseURL}/api/reviews/${id}/resolve`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
  for (const [headers, body, sentence] of [
    [{}, { action: "answer", response: "release-15" }, "Only the Mission Control dashboard can answer this card."],
    [{}, { action: "dismiss" }, "Only the Mission Control dashboard can answer this card."],
    [{ "x-harness-token": token(daemon) }, { action: "answer", response: "release-15", by: "human" },
      "Only the Mission Control dashboard can answer this card."],
    [{ "x-mission-operation-actor": "foreman" }, { action: "answer", response: "release-15", by: "foreman" },
      "Only Foreman can answer this card as Foreman."],
  ] as const) {
    const refused = await post(headers, body);
    expect(refused.status, JSON.stringify(body)).toBe(403);
    expect(await refused.json()).toEqual({ error: sentence });
  }

  // The card is still the operator's, and their click answers it.
  const textarea = inbox.getByRole("textbox", { name: "Your answer" });
  await expect(textarea).toBeVisible();
  await textarea.fill("release-16");
  await inbox.getByRole("button", { name: "Send answer" }).click();
  await expect(inbox).toBeHidden();
  const result = await agentResult(daemon, id);
  expect(result.status).toBe("answered");
  expect(result.response).toBe("release-16");
});

test("live voice transcription remains visible above the Inbox in center capsule and corner placements without obscuring controls", async ({
  dashboard,
  daemon,
}) => {
  await setDirectAnswersFlag(daemon, true);
  await dashboard.setViewportSize({ width: 1280, height: 800 });
  await setupCards(dashboard, daemon, 30);
  const cfg = await dashboard.request.put(`${daemon.baseURL}/api/voice/config`, {
    data: {
      listeningMode: "always-on",
      separatorWord: "bagel",
      transcriptStyle: "capsule",
      transcriptCorner: "bottom-right",
    },
  });
  expect(cfg.ok()).toBe(true);
  for (const name of ["Steve", "Carol", "Will"]) {
    expect(
      (
        await dashboard.request.post(`${daemon.baseURL}/api/residents/profiles`, {
          data: {
            settings: {
              loop: { enabled: true },
              identity: { name, description: "Builds" },
              persona: { personaId: "builtin:code-risk-reviewer" },
            },
          },
        })
      ).ok(),
    ).toBe(true);
  }

  await dispatch(dashboard, daemon);
  const question = "Which session storage backend should we use?";
  await ask(daemon, {
    kind: "input",
    title: question,
    body: `${question}\n\nLocal SQLite avoids extra infrastructure; Redis supports multi-node workers.`,
    decisions: [
      {
        id: "q",
        question,
        allowOther: true,
        options: [
          { id: "o0", label: "SQLite table in existing DB", detail: "Zero new dependencies.", recommended: true },
          { id: "o1", label: "Redis with TTL expiration", detail: "Fast shared store across workers." },
        ],
      },
    ],
  });

  const listener = await beListener(daemon);
  let transcriptOnset = 0;
  const sendLiveWords = async (text: string) => {
    transcriptOnset += 1;
    expect(await transcriptSample(daemon, { phase: "words", onset: transcriptOnset, text })).toBe(true);
  };
  try {
    // Start live transcription BEFORE opening the Inbox so opening the dialog verifies that
    // live transcription stays visible and transitions into the Inbox's bottom gutter.
    await sendLiveWords("Use SQLite behind a SessionStore interface so Redis can drop in later");

    const transcript = dashboard.getByRole("complementary", { name: "Live voice transcript" });
    await expect(transcript).toBeVisible();
    await expect(transcript).toHaveClass(/vt-capsule/);
    await expect(transcript).toHaveCSS("bottom", "48px");
    expect(
      await dashboard.evaluate(() => ({
        clearance: document.querySelector<HTMLElement>(".modal-backdrop")?.style.getPropertyValue("--vt-inbox-clearance") ?? "",
        rootClearance: document.documentElement.style.getPropertyValue("--vt-inbox-clearance"),
        maxHeight:
          document
            .querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!
            .style.getPropertyValue("--vt-inbox-max-height"),
      })),
    ).toEqual({ clearance: "", rootClearance: "", maxHeight: "" });

    const inbox = await openInbox(dashboard);
    const answerBox = inbox.getByRole("textbox", { name: `Your answer: ${question}` });
    await answerBox.fill("Use SQLite behind a SessionStore interface so Redis can drop in later.");

    await expect(transcript).toBeVisible();
    await expect(transcript).toHaveClass(/vt-capsule/);
    await expect(transcript).toHaveCSS("bottom", "12px");
    await expect(transcript).toBeInViewport({ ratio: 1 });
    // Live transcript is hosted inside the active modal dialog's accessibility boundary.
    await expect(inbox.getByRole("complementary", { name: "Live voice transcript" })).toBeVisible();
    await expect
      .poll(async () =>
        dashboard.evaluate(() => {
          const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
          const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
          const backdrop = modal.parentElement as HTMLElement;
          return {
            clearanceSet: Boolean(backdrop.style.getPropertyValue("--vt-inbox-clearance")),
            rootClearance: document.documentElement.style.getPropertyValue("--vt-inbox-clearance"),
            modalClearsTranscript: modal.getBoundingClientRect().bottom <= aside.getBoundingClientRect().top,
          };
        }),
      )
      .toEqual({ clearanceSet: true, rootClearance: "", modalClearsTranscript: true });

    // Confirm transcript stays centered in the bottom gutter and does not overlap the Inbox modal or controls.
    const layout = await dashboard.evaluate(() => {
      const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
      const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
      const submit = modal.querySelector<HTMLButtonElement>("button.btn-approve")!;
      const dismiss = modal.querySelector<HTMLButtonElement>(".decisions-actions button.btn-ghost")!;
      const close = modal.querySelector<HTMLButtonElement>(".modal-head button.btn-ghost")!;
      const tRect = aside.getBoundingClientRect();
      const mRect = modal.getBoundingClientRect();
      const sRect = submit.getBoundingClientRect();
      const dRect = dismiss.getBoundingClientRect();
      const cRect = close.getBoundingClientRect();
      const hitAt = (r: DOMRect) => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const tStyle = getComputedStyle(aside);
      return {
        pointerEvents: tStyle.pointerEvents,
        transcriptCentered: Math.abs(tRect.left + tRect.width / 2 - window.innerWidth / 2) <= 2,
        modalBottom: mRect.bottom,
        transcriptTop: tRect.top,
        submitHit: submit.contains(hitAt(sRect)),
        dismissHit: dismiss.contains(hitAt(dRect)),
        closeHit: close.contains(hitAt(cRect)),
      };
    });

    expect(layout.pointerEvents, "live voice transcript stays click-through outside scrollable text").toBe("none");
    expect(layout.transcriptCentered, "capsule stays centered horizontally").toBe(true);
    expect(layout.modalBottom, "Inbox stops cleanly above the live voice transcript").toBeLessThanOrEqual(
      layout.transcriptTop,
    );
    expect(layout.submitHit, "Submit button is unobstructed and directly clickable").toBe(true);
    expect(layout.dismissHit, "Dismiss button is unobstructed and directly clickable").toBe(true);
    expect(layout.closeHit, "Close button is unobstructed and directly clickable").toBe(true);

    // When the live transcript fits without scrolling, it stays out of the modal Tab order:
    // Tab from Submit wraps directly to Close (esc) and Shift+Tab returns directly to Submit.
    expect(
      await dashboard.evaluate(() => {
        const text = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"] .vt-text')!;
        return { scrolls: text.scrollHeight > text.clientHeight, tabIndex: text.getAttribute("tabindex") };
      }),
    ).toEqual({ scrolls: false, tabIndex: null });
    const desktopSubmit = inbox.getByRole("button", { name: "Submit" });
    const desktopClose = inbox.getByRole("button", { name: "Close (esc)" });
    await desktopSubmit.focus();
    await expect(desktopSubmit).toBeFocused();
    await dashboard.keyboard.press("Tab");
    await expect(desktopClose).toBeFocused();
    await dashboard.keyboard.press("Shift+Tab");
    await expect(desktopSubmit).toBeFocused();

    await capture(dashboard, "live-voice-capsule-above-inbox");

    // Switch to corner card placement while Inbox remains open: still visible above backdrop and clear of Inbox.
    expect(
      (
        await dashboard.request.put(`${daemon.baseURL}/api/voice/config`, {
          data: { transcriptStyle: "card", transcriptCorner: "bottom-right" },
        })
      ).ok(),
    ).toBe(true);
    await sendLiveWords("Use SQLite behind a SessionStore interface so Redis can drop in later today");
    await expect(transcript).toHaveClass(/vt-card/);
    await expect(transcript).toHaveClass(/vt-bottom-right/);
    await expect
      .poll(async () =>
        dashboard.evaluate(() => {
          const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
          const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
          return modal.getBoundingClientRect().bottom <= aside.getBoundingClientRect().top;
        }),
      )
      .toBe(true);
    await capture(dashboard, "live-voice-corner-above-inbox");

    // Toast-lift case: blur the answer box so spoken resident messages raise voice confirmation
    // toast cards while live transcription stays active above the Inbox, lifting clear of both
    // the toast stack and the Inbox footer.
    await answerBox.blur();
    await sayAccepted(daemon, "Steve, check the build, bagel, Carol, inspect the release notes", { id: "lift-pair" });
    await sayAccepted(daemon, "Will, verify the staging rollout checklist", { id: "lift-third" });
    await expect(dashboard.locator(".voice-card-stack .voice-card")).toHaveCount(3);
    await sendLiveWords(
      "Use SQLite behind a SessionStore interface so Redis can drop in later without breaking active sessions or toast cards",
    );

    await expect(transcript).toBeVisible();
    await expect(transcript).toBeInViewport({ ratio: 1 });
    await expect
      .poll(async () =>
        dashboard.evaluate(() => {
          const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
          const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
          const stack = document.querySelector<HTMLElement>(".voice-card-stack")!;
          const tRect = aside.getBoundingClientRect();
          const mRect = modal.getBoundingClientRect();
          const sRect = stack.getBoundingClientRect();
          const cards = [...stack.querySelectorAll<HTMLElement>(".voice-card")].map((c) => c.getBoundingClientRect());
          const cardOverlap = cards.some((c) => {
            const top = Math.max(c.top, sRect.top, tRect.top);
            const bottom = Math.min(c.bottom, sRect.bottom, tRect.bottom);
            const left = Math.max(c.left, tRect.left);
            const right = Math.min(c.right, tRect.right);
            return bottom > top && right > left;
          });
          return {
            lifted: parseFloat(aside.style.getPropertyValue("--vt-lift") || "0") > 0,
            modalClearsTranscript: mRect.bottom <= tRect.top,
            cardOverlap,
          };
        }),
      )
      .toEqual({ lifted: true, modalClearsTranscript: true, cardOverlap: false });

    const submitButton = inbox.getByRole("button", { name: "Submit" });
    const dismissButton = inbox.locator(".decisions-actions").getByRole("button", { name: "Dismiss" });
    await submitButton.scrollIntoViewIfNeeded();
    const toastLiftHits = await dashboard.evaluate(() => {
      const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
      const submit = modal.querySelector<HTMLButtonElement>("button.btn-approve")!;
      const dismiss = modal.querySelector<HTMLButtonElement>(".decisions-actions button.btn-ghost")!;
      const hitAt = (r: DOMRect) => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        submitHit: submit.contains(hitAt(submit.getBoundingClientRect())),
        dismissHit: dismiss.contains(hitAt(dismiss.getBoundingClientRect())),
      };
    });
    expect(toastLiftHits.submitHit, "Submit stays unobstructed while transcript is lifted above toasts").toBe(true);
    expect(toastLiftHits.dismissHit, "Dismiss stays unobstructed while transcript is lifted above toasts").toBe(true);
    await capture(dashboard, "live-voice-toast-lift-above-inbox");

    // Short viewport with a wrapped centered capsule transcript: keep transcript visible,
    // Inbox controls reachable after scrolling the pane, and recover space once transcription ends.
    expect(
      (
        await dashboard.request.put(`${daemon.baseURL}/api/voice/config`, {
          data: { transcriptStyle: "capsule", transcriptCorner: "bottom-right" },
        })
      ).ok(),
    ).toBe(true);
    await dashboard.setViewportSize({ width: 900, height: 460 });
    const longWrappedWords =
      "Use SQLite behind a SessionStore interface so Redis can drop in later once multi-node workers arrive, and keep the migration path reversible with clear operational telemetry on every login";
    await sendLiveWords(longWrappedWords);

    await expect(transcript).toHaveClass(/vt-capsule/);
    await expect(transcript).toBeVisible();
    await expect(transcript).toBeInViewport({ ratio: 1 });
    const readVisibleTranscriptLines = () =>
      dashboard.evaluate(() => {
        const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
        const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
        const text = aside.querySelector<HTMLElement>(".vt-text")!;
        const asideRect = aside.getBoundingClientRect();
        const textRect = text.getBoundingClientRect();
        const asideStyle = getComputedStyle(aside);
        const clipTop = Math.max(
          0,
          asideRect.top + parseFloat(asideStyle.borderTopWidth) + parseFloat(asideStyle.paddingTop),
          textRect.top,
        );
        const clipBottom = Math.min(
          window.innerHeight,
          asideRect.bottom - parseFloat(asideStyle.borderBottomWidth) - parseFloat(asideStyle.paddingBottom),
          textRect.bottom,
        );
        const clipLeft = Math.max(0, asideRect.left, textRect.left);
        const clipRight = Math.min(window.innerWidth, asideRect.right, textRect.right);
        const range = document.createRange();
        range.selectNodeContents(text);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
        const isReadable = (r: DOMRect) =>
          r.height >= 12 &&
          r.top >= clipTop - 1 &&
          r.bottom <= clipBottom + 1 &&
          r.left >= clipLeft - 1 &&
          r.right <= clipRight + 1;
        return {
          modalClearsTranscript: modal.getBoundingClientRect().bottom <= asideRect.top,
          completeLineReadable: rects.some(isReadable),
          firstLineReadable: rects.length > 0 && isReadable(rects[0]!),
          lastLineReadable: rects.length > 0 && isReadable(rects[rects.length - 1]!),
          scrolls: text.scrollHeight > text.clientHeight,
          scrollTop: text.scrollTop,
          remainingBottom: text.scrollHeight - text.clientHeight - text.scrollTop,
          tabIndex: text.getAttribute("tabindex"),
          pointerEvents: getComputedStyle(text).pointerEvents,
        };
      });

    await expect
      .poll(async () => {
        const state = await readVisibleTranscriptLines();
        return {
          modalClearsTranscript: state.modalClearsTranscript,
          completeLineReadable: state.completeLineReadable,
          scrolls: state.scrolls,
          tabIndex: state.tabIndex,
          pointerEvents: state.pointerEvents,
        };
      })
      .toEqual({
        modalClearsTranscript: true,
        completeLineReadable: true,
        scrolls: true,
        tabIndex: "0",
        pointerEvents: "auto",
      });

    // Reach the scrollable live transcript by keyboard from the open Inbox without leaving
    // the modal trap, then verify End and Home reveal both ends of the transcript.
    const tabInsideDialogUntil = async (
      dialogSelector: string,
      target: ReturnType<typeof dashboard.locator>,
      key: "Tab" | "Shift+Tab" = "Tab",
      maxSteps = 24,
    ) => {
      for (let i = 0; i < maxSteps; i++) {
        await dashboard.keyboard.press(key);
        const insideDialog = await dashboard.evaluate(
          (sel) => {
            const dialog = document.querySelector<HTMLElement>(sel);
            return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement));
          },
          dialogSelector,
        );
        expect(insideDialog, `keyboard focus stayed inside ${dialogSelector} on ${key} step ${i + 1}`).toBe(true);
        if (await target.evaluate((el) => el === document.activeElement)) return;
      }
      await expect(target).toBeFocused();
    };

    const transcriptText = transcript.locator(".vt-text");
    await submitButton.scrollIntoViewIfNeeded();
    await submitButton.focus();
    await expect(submitButton).toBeFocused();
    await tabInsideDialogUntil(".attention-inbox", transcriptText, "Tab");
    await expect(transcriptText).toBeFocused();
    // Keyboard navigation can outlast a five-second speech sample on CI.
    // Keep speaking while testing the scroll controls.
    await sendLiveWords(longWrappedWords);
    await dashboard.keyboard.press("End");
    await expect
      .poll(async () => {
        const state = await readVisibleTranscriptLines();
        return state.remainingBottom <= 2 && state.lastLineReadable;
      })
      .toBe(true);
    await dashboard.keyboard.press("Home");
    await expect
      .poll(async () => {
        const state = await readVisibleTranscriptLines();
        return state.scrollTop <= 2 && state.firstLineReadable;
      })
      .toBe(true);
    // Tab from the transcript wraps back to the first Inbox control rather than escaping to
    // the background page, and Shift+Tab from that first control stays inside the dialog and
    // returns to the transcript and Submit.
    const closeButton = inbox.getByRole("button", { name: "Close (esc)" });
    await tabInsideDialogUntil(".attention-inbox", closeButton, "Tab");
    await expect(closeButton).toBeFocused();
    await tabInsideDialogUntil(".attention-inbox", transcriptText, "Shift+Tab");
    await expect(transcriptText).toBeFocused();
    await tabInsideDialogUntil(".attention-inbox", submitButton, "Shift+Tab");
    await expect(submitButton).toBeFocused();

    await submitButton.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect(submitButton).toBeInViewport({ ratio: 1 });
    await expect(dismissButton).toBeInViewport({ ratio: 1 });
    const shortViewportLayout = await dashboard.evaluate(() => {
      const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
      const submit = modal.querySelector<HTMLButtonElement>("button.btn-approve")!;
      const dismiss = modal.querySelector<HTMLButtonElement>(".decisions-actions button.btn-ghost")!;
      const hitAt = (r: DOMRect) => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const mRect = modal.getBoundingClientRect();
      return {
        modalBottom: mRect.bottom,
        modalHeight: mRect.height,
        submitHit: submit.contains(hitAt(submit.getBoundingClientRect())),
        dismissHit: dismiss.contains(hitAt(dismiss.getBoundingClientRect())),
      };
    });
    expect(shortViewportLayout.submitHit, "Submit is clickable in a short viewport after scrolling").toBe(true);
    expect(shortViewportLayout.dismissHit, "Dismiss is clickable in a short viewport after scrolling").toBe(true);
    await capture(dashboard, "live-voice-short-viewport-above-inbox");

    // Very short viewport (240px) with stacked voice confirmations still open:
    // the shared gutter budget shrinks top inset, slides the transcript beside the toast stack,
    // and keeps Inbox actions, live transcript text, and confirmation Cancel/Send now controls
    // all unobstructed and reachable - including when the transcript is a short 1-line utterance
    // and when the viewport is narrow enough to require compact confirmation cards.
    await dashboard.setViewportSize({ width: 900, height: 240 });
    await sendLiveWords(longWrappedWords);
    const expectConfirmationControlsClickable = async (context: string) => {
      const firstConfirmation = dashboard.locator(".voice-card-stack .voice-card").first();
      for (const control of [
        firstConfirmation.getByRole("button", { name: "Cancel", exact: true }),
        firstConfirmation.getByRole("button", { name: /^Send/ }),
      ]) {
        await control.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await expect(control).toBeInViewport({ ratio: 1 });
        const hitTarget = await control.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(hit && el.contains(hit));
        });
        expect(hitTarget, `Voice confirmation action stays directly clickable (${context})`).toBe(true);
      }
    };

    await expect
      .poll(async () => {
        const state = await readVisibleTranscriptLines();
        return {
          modalClearsTranscript: state.modalClearsTranscript,
          completeLineReadable: state.completeLineReadable,
        };
      })
      .toEqual({
        modalClearsTranscript: true,
        completeLineReadable: true,
      });
    await submitButton.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect(submitButton).toBeInViewport({ ratio: 1 });
    await expect(dismissButton).toBeInViewport({ ratio: 1 });
    const constrainedViewportLayout = await dashboard.evaluate(() => {
      const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
      const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
      const stack = document.querySelector<HTMLElement>(".voice-card-stack")!;
      const detail = modal.querySelector<HTMLElement>(".inbox-split-pane")!;
      const submit = modal.querySelector<HTMLButtonElement>("button.btn-approve")!;
      const dismiss = modal.querySelector<HTMLButtonElement>(".decisions-actions button.btn-ghost")!;
      const hitAt = (r: DOMRect) => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const mRect = modal.getBoundingClientRect();
      const tRect = aside.getBoundingClientRect();
      const sRect = stack.getBoundingClientRect();
      return {
        detailHeight: detail.clientHeight,
        stackHeight: sRect.height,
        stackClearsModal: sRect.top >= mRect.bottom - 1,
        transcriptClearsStack: tRect.right <= sRect.left + 12,
        besideStack: aside.getAttribute("data-vt-beside-stack"),
        submitHit: submit.contains(hitAt(submit.getBoundingClientRect())),
        dismissHit: dismiss.contains(hitAt(dismiss.getBoundingClientRect())),
      };
    });
    expect(constrainedViewportLayout.detailHeight, "Inbox keeps a usable scroll pane at 240px").toBeGreaterThanOrEqual(36);
    expect(constrainedViewportLayout.stackHeight, "Voice confirmation stack keeps a usable scroll area at 240px").toBeGreaterThanOrEqual(80);
    expect(constrainedViewportLayout.stackClearsModal, "Voice confirmation stack stays clear of Inbox at 240px").toBe(true);
    expect(constrainedViewportLayout.transcriptClearsStack, "Transcript sits beside the voice confirmation stack at 240px").toBe(true);
    expect(constrainedViewportLayout.besideStack).toBe("true");
    expect(constrainedViewportLayout.submitHit, "Submit stays directly clickable at 240px with stacked toasts").toBe(true);
    expect(constrainedViewportLayout.dismissHit, "Dismiss stays directly clickable at 240px with stacked toasts").toBe(true);
    await expectConfirmationControlsClickable("900x240 long transcript");

    // Short 1-line transcript in side-by-side mode: backdrop clearance still reserves room for
    // the taller confirmation stack so the stack never extends into the Inbox on the right.
    await sendLiveWords("Use SQLite behind a SessionStore interface so Redis can drop in later");
    await expect
      .poll(async () =>
        dashboard.evaluate(() => {
          const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
          const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
          const stack = document.querySelector<HTMLElement>(".voice-card-stack")!;
          const mRect = modal.getBoundingClientRect();
          const tRect = aside.getBoundingClientRect();
          const sRect = stack.getBoundingClientRect();
          return {
            besideStack: aside.getAttribute("data-vt-beside-stack"),
            transcriptShorterThanStack: tRect.height < sRect.height,
            stackClearsModal: sRect.top >= mRect.bottom - 1,
            modalClearsTranscript: mRect.bottom <= tRect.top,
          };
        }),
      )
      .toEqual({
        besideStack: "true",
        transcriptShorterThanStack: true,
        stackClearsModal: true,
        modalClearsTranscript: true,
      });
    await submitButton.scrollIntoViewIfNeeded();
    const shortUtteranceHits = await dashboard.evaluate(() => {
      const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
      const submit = modal.querySelector<HTMLButtonElement>("button.btn-approve")!;
      const dismiss = modal.querySelector<HTMLButtonElement>(".decisions-actions button.btn-ghost")!;
      const hitAt = (r: DOMRect) => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        submitHit: submit.contains(hitAt(submit.getBoundingClientRect())),
        dismissHit: dismiss.contains(hitAt(dismiss.getBoundingClientRect())),
      };
    });
    expect(shortUtteranceHits.submitHit, "Submit stays clear when side-by-side transcript shrinks to one line").toBe(true);
    expect(shortUtteranceHits.dismissHit, "Dismiss stays clear when side-by-side transcript shrinks to one line").toBe(true);
    await expectConfirmationControlsClickable("900x240 short transcript");

    // Very short centered transcript at 900x240 exits side-by-side mode horizontally, yet the
    // confirmation stack still stays capped to the gutter so it never extends over the Inbox.
    await sendLiveWords("Use SQLite");
    await expect
      .poll(async () =>
        dashboard.evaluate(() => {
          const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
          const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
          const stack = document.querySelector<HTMLElement>(".voice-card-stack")!;
          const mRect = modal.getBoundingClientRect();
          const tRect = aside.getBoundingClientRect();
          const sRect = stack.getBoundingClientRect();
          return {
            besideStack: aside.getAttribute("data-vt-beside-stack"),
            stackUsable: sRect.height >= 80,
            stackClearsModal: sRect.top >= mRect.bottom - 1,
            modalClearsTranscript: mRect.bottom <= tRect.top,
          };
        }),
      )
      .toEqual({
        besideStack: null,
        stackUsable: true,
        stackClearsModal: true,
        modalClearsTranscript: true,
      });
    await submitButton.scrollIntoViewIfNeeded();
    const exitedBesideHits = await dashboard.evaluate(() => {
      const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
      const submit = modal.querySelector<HTMLButtonElement>("button.btn-approve")!;
      const dismiss = modal.querySelector<HTMLButtonElement>(".decisions-actions button.btn-ghost")!;
      const hitAt = (r: DOMRect) => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        submitHit: submit.contains(hitAt(submit.getBoundingClientRect())),
        dismissHit: dismiss.contains(hitAt(dismiss.getBoundingClientRect())),
      };
    });
    expect(exitedBesideHits.submitHit, "Submit stays clear after short transcript exits side-by-side mode").toBe(true);
    expect(exitedBesideHits.dismissHit, "Dismiss stays clear after short transcript exits side-by-side mode").toBe(true);
    await expectConfirmationControlsClickable("900x240 exited side-by-side");

    // Narrow, short viewports (420x240 and 280x240): confirmation cards compact side-by-side
    // within the single gutter budget while keeping Inbox, transcript, and Cancel/Send now clear.
    for (const width of [420, 280]) {
      await dashboard.setViewportSize({ width, height: 240 });
      await sendLiveWords(
        "Use SQLite behind a SessionStore interface so Redis can drop in later once multi-node workers arrive",
      );
      await expect
        .poll(async () => {
          const state = await readVisibleTranscriptLines();
          const geom = await dashboard.evaluate(() => {
            const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
            const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
            const stack = document.querySelector<HTMLElement>(".voice-card-stack")!;
            const mRect = modal.getBoundingClientRect();
            const tRect = aside.getBoundingClientRect();
            const sRect = stack.getBoundingClientRect();
            return {
              besideStack: aside.getAttribute("data-vt-beside-stack"),
              compactStack: stack.getAttribute("data-compact"),
              stackHeight: sRect.height,
              stackClearsModal: sRect.top >= mRect.bottom - 1,
              transcriptClearsStack: tRect.right <= sRect.left + 12,
            };
          });
          return {
            modalClearsTranscript: state.modalClearsTranscript,
            completeLineReadable: state.completeLineReadable,
            besideStack: geom.besideStack,
            compactStack: geom.compactStack,
            stackUsable: geom.stackHeight >= 80,
            stackClearsModal: geom.stackClearsModal,
            transcriptClearsStack: geom.transcriptClearsStack,
          };
        })
        .toEqual({
          modalClearsTranscript: true,
          completeLineReadable: true,
          besideStack: "true",
          compactStack: "true",
          stackUsable: true,
          stackClearsModal: true,
          transcriptClearsStack: true,
        });
      await submitButton.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await expect(submitButton).toBeInViewport({ ratio: 1 });
      await expect(dismissButton).toBeInViewport({ ratio: 1 });
      const narrowShortHits = await dashboard.evaluate(() => {
        const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
        const submit = modal.querySelector<HTMLButtonElement>("button.btn-approve")!;
        const dismiss = modal.querySelector<HTMLButtonElement>(".decisions-actions button.btn-ghost")!;
        const hitAt = (r: DOMRect) => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          submitHit: submit.contains(hitAt(submit.getBoundingClientRect())),
          dismissHit: dismiss.contains(hitAt(dismiss.getBoundingClientRect())),
        };
      });
      expect(narrowShortHits.submitHit, `Submit stays directly clickable at ${width}x240 with stacked toasts`).toBe(true);
      expect(narrowShortHits.dismissHit, `Dismiss stays directly clickable at ${width}x240 with stacked toasts`).toBe(true);
      await expectConfirmationControlsClickable(`${width}x240 narrow short viewport`);
      if (width === 280) {
        await submitButton.scrollIntoViewIfNeeded();
        await dashboard
          .locator(".voice-card-stack .voice-card")
          .first()
          .locator(".vc-row")
          .last()
          .evaluate((el) => el.scrollIntoView({ block: "center" }));
        await dashboard.mouse.move(1, 1);
        await capture(dashboard, "live-voice-280x240-beside-confirmations");
      }
    }

    await dashboard.setViewportSize({ width: 900, height: 460 });
    await expect(transcript).not.toHaveAttribute("data-vt-beside-stack", "true");
    await expect(dashboard.locator(".voice-card-stack")).not.toHaveAttribute("data-compact", "true");

    // End transcription while the 3 voice confirmations are STILL pending: the transcript leaves,
    // yet the Inbox keeps reserving bottom clearance for the confirmation stack so Submit, Dismiss,
    // Cancel, and Send now remain completely unobstructed at both 900x460 and 900x240.
    expect(await transcriptSample(daemon, { phase: "ready" })).toBe(true);
    await expect(transcript).toHaveCount(0);
    for (const height of [460, 240]) {
      await dashboard.setViewportSize({ width: 900, height });
      await expect
        .poll(() =>
          dashboard.evaluate(() => {
            const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
            const backdrop = modal.parentElement as HTMLElement;
            const stack = document.querySelector<HTMLElement>(".voice-card-stack")!;
            const mRect = modal.getBoundingClientRect();
            const sRect = stack.getBoundingClientRect();
            return {
              clearanceSet: Boolean(backdrop.style.getPropertyValue("--vt-inbox-clearance")),
              stackHeightUsable: sRect.height >= 80,
              stackClearsModal: sRect.top >= mRect.bottom - 1,
            };
          }),
        )
        .toEqual({
          clearanceSet: true,
          stackHeightUsable: true,
          stackClearsModal: true,
        });
      await submitButton.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await expect(submitButton).toBeInViewport({ ratio: 1 });
      await expect(dismissButton).toBeInViewport({ ratio: 1 });
      const noTranscriptHits = await dashboard.evaluate(() => {
        const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
        const submit = modal.querySelector<HTMLButtonElement>("button.btn-approve")!;
        const dismiss = modal.querySelector<HTMLButtonElement>(".decisions-actions button.btn-ghost")!;
        const hitAt = (r: DOMRect) => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          submitHit: submit.contains(hitAt(submit.getBoundingClientRect())),
          dismissHit: dismiss.contains(hitAt(dismiss.getBoundingClientRect())),
        };
      });
      expect(noTranscriptHits.submitHit, `Submit stays clickable with confirmations and no transcript at 900x${height}`).toBe(true);
      expect(noTranscriptHits.dismissHit, `Dismiss stays clickable with confirmations and no transcript at 900x${height}`).toBe(true);
      await expectConfirmationControlsClickable(`900x${height} confirmations without transcript`);
      if (height === 460) {
        await submitButton.scrollIntoViewIfNeeded();
        await dashboard
          .locator(".voice-card-stack .voice-card")
          .first()
          .locator(".vc-row")
          .last()
          .evaluate((el) => el.scrollIntoView({ block: "center" }));
        await dashboard.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await dashboard.mouse.move(1, 1);
        await capture(dashboard, "live-voice-confirmations-without-transcript");
      }
    }

    // Now clear every voice card (cancel the 3 pending confirmations and dismiss their notices):
    // once no transcript and no visible voice cards remain, the Inbox recovers its full height.
    await dashboard.setViewportSize({ width: 900, height: 460 });
    const visibleCards = dashboard.locator(".voice-card-stack .voice-card:not([hidden])");
    const visibleCancel = visibleCards.getByRole("button", { name: "Cancel", exact: true }).first();
    const visibleDismiss = visibleCards.locator(".vc-dismiss").first();
    for (let attempt = 0; attempt < 20 && (await visibleCards.count()) > 0; attempt++) {
      if (await visibleCancel.count()) {
        await visibleCancel.click({ timeout: 2000 }).catch(() => {});
      } else if (await visibleDismiss.count()) {
        await visibleDismiss.click({ force: true, timeout: 2000 }).catch(() => {});
      } else {
        await visibleCards.first().click({ timeout: 2000 }).catch(() => {});
      }
      await dashboard.waitForTimeout(100);
    }
    await expect(visibleCards).toHaveCount(0);
    await expect
      .poll(async () =>
        dashboard.evaluate(() => {
          const modal = document.querySelector<HTMLElement>(".attention-inbox")!;
          const backdrop = modal.parentElement as HTMLElement;
          const mRect = modal.getBoundingClientRect();
          return {
            clearanceProp: backdrop.style.getPropertyValue("--vt-inbox-clearance"),
            topInsetProp: backdrop.style.getPropertyValue("--vt-inbox-top-inset"),
            modalBottom: mRect.bottom,
            modalHeight: mRect.height,
          };
        }),
      )
      .toEqual(
        expect.objectContaining({
          clearanceProp: "",
          topInsetProp: "",
        }),
      );
    const recoveredLayout = await dashboard.evaluate(() => {
      const mRect = document.querySelector<HTMLElement>(".attention-inbox")!.getBoundingClientRect();
      return { modalBottom: mRect.bottom, modalHeight: mRect.height };
    });
    expect(recoveredLayout.modalHeight, "Inbox recovers vertical height after transcription and confirmations end").toBeGreaterThan(
      shortViewportLayout.modalHeight + 20,
    );
    expect(recoveredLayout.modalBottom, "Inbox expands into the recovered bottom space").toBeGreaterThan(
      shortViewportLayout.modalBottom + 20,
    );

    // Restart live transcription while the Inbox is open, then close the Inbox without ending
    // transcription and verify the transcript stays visible and returns to its non-Inbox placement.
    await dashboard.setViewportSize({ width: 1280, height: 800 });
    await sendLiveWords("Keep the transcript visible across closing the Inbox");
    await expect(transcript).toBeVisible();
    await expect(inbox.getByRole("complementary", { name: "Live voice transcript" })).toBeVisible();
    await expect
      .poll(() =>
        dashboard.evaluate(() =>
          Boolean(
            (document.querySelector<HTMLElement>(".attention-inbox")?.parentElement as HTMLElement | null)
              ?.style.getPropertyValue("--vt-inbox-clearance"),
          ),
        ),
      )
      .toBe(true);

    await closeButton.click();
    await expect(inbox).toBeHidden();
    await expect(transcript).toBeVisible();
    await expect(transcript).toHaveCSS("bottom", "48px");
    await expect
      .poll(() =>
        dashboard.evaluate(() => ({
          clearance: document.querySelector<HTMLElement>(".modal-backdrop")?.style.getPropertyValue("--vt-inbox-clearance") ?? "",
          rootClearance: document.documentElement.style.getPropertyValue("--vt-inbox-clearance"),
          maxHeight:
            document
              .querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!
              .style.getPropertyValue("--vt-inbox-max-height"),
        })),
      )
      .toEqual({ clearance: "", rootClearance: "", maxHeight: "" });

    // Standalone Review modal: verify transcript clearance, unobstructed Submit control, and
    // keyboard Tab wrap between the Review modal, pending confirmations, and the scrollable live transcript.
    await sayAccepted(daemon, "Steve, check the build, bagel, Carol, inspect the release notes", { id: "review-pair" });
    await sayAccepted(daemon, "Will, verify the staging rollout checklist", { id: "review-third" });
    await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    await dashboard.locator(".console-detail").getByRole("button", { name: /to review/ }).click();
    const reviewModal = dashboard.getByRole("dialog", { name: "Review request" });
    await expect(reviewModal).toBeVisible();
    await expectContentClearsBorder(reviewModal);

    await dashboard.setViewportSize({ width: 900, height: 460 });
    const reviewWords =
      "Standalone review modal clearance keeps Submit clickable while a long wrapped transcript overflows and remains reachable by Tab from the open dialog without escaping behind the backdrop";
    await sendLiveWords(reviewWords);

    await expect(transcript).toBeVisible();
    // Live transcript is hosted inside the standalone Review modal's accessibility boundary.
    await expect(reviewModal.getByRole("complementary", { name: "Live voice transcript" })).toBeVisible();
    await expect
      .poll(async () =>
        dashboard.evaluate(() => {
          const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
          const modal = document.querySelector<HTMLElement>(".review-modal")!;
          const backdrop = modal.parentElement as HTMLElement;
          const text = aside.querySelector<HTMLElement>(".vt-text")!;
          return {
            clearanceSet: Boolean(backdrop.style.getPropertyValue("--vt-inbox-clearance")),
            rootClearance: document.documentElement.style.getPropertyValue("--vt-inbox-clearance"),
            modalClearsTranscript: modal.getBoundingClientRect().bottom <= aside.getBoundingClientRect().top,
            scrolls: text.scrollHeight > text.clientHeight,
            tabIndex: text.getAttribute("tabindex"),
          };
        }),
      )
      .toEqual({ clearanceSet: true, rootClearance: "", modalClearsTranscript: true, scrolls: true, tabIndex: "0" });

    const reviewSubmit = reviewModal.getByRole("button", { name: "Submit" });
    const reviewClose = reviewModal.getByRole("button", { name: "Close (esc)" });
    await reviewSubmit.scrollIntoViewIfNeeded();
    expect(
      await dashboard.evaluate(() => {
        const modal = document.querySelector<HTMLElement>(".review-modal")!;
        const submit = modal.querySelector<HTMLButtonElement>("button.btn-approve")!;
        const r = submit.getBoundingClientRect();
        return submit.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      }),
      "Submit inside the standalone Review modal stays unobstructed above the live transcript",
    ).toBe(true);

    // Pending voice confirmations stay inside the standalone Review modal's keyboard Tab cycle
    // so both Cancel and Send now can be reached and activated by keyboard without closing review.
    const pendingInReview = reviewModal
      .locator(".voice-card-stack .voice-card")
      .filter({ has: dashboard.getByRole("button", { name: "Cancel", exact: true }) });
    await expect(pendingInReview).toHaveCount(3);

    await reviewSubmit.focus();
    await expect(reviewSubmit).toBeFocused();
    const cancelByKeyboard = pendingInReview.first().getByRole("button", { name: "Cancel", exact: true });
    await tabInsideDialogUntil(".review-modal", cancelByKeyboard, "Tab");
    await expect(cancelByKeyboard).toBeFocused();
    await dashboard.keyboard.press("Enter");
    await expect(pendingInReview).toHaveCount(2);
    await expect(reviewModal).toBeVisible();

    await reviewSubmit.focus();
    const sendNowByKeyboard = pendingInReview.first().getByRole("button", { name: /^Send/ });
    await tabInsideDialogUntil(".review-modal", sendNowByKeyboard, "Tab");
    await expect(sendNowByKeyboard).toBeFocused();
    await dashboard.keyboard.press("Enter");
    await expect(pendingInReview).toHaveCount(1);
    await expect(reviewModal).toBeVisible();

    // Scrollable live transcript and modal close action remain in the same keyboard cycle.
    await sendLiveWords(reviewWords);
    await tabInsideDialogUntil(".review-modal", transcriptText, "Tab");
    await expect(transcriptText).toBeFocused();
    await tabInsideDialogUntil(".review-modal", reviewClose, "Tab");
    await expect(reviewClose).toBeFocused();
    await tabInsideDialogUntil(".review-modal", transcriptText, "Shift+Tab");
    await expect(transcriptText).toBeFocused();

    await dashboard.setViewportSize({ width: 1280, height: 800 });
    // Check that this sample survives close, without sending anything after it.
    const closingWords = "Keep the transcript visible across closing Review";
    await sendLiveWords(closingWords);
    await expect(reviewModal.getByRole("complementary", { name: "Live voice transcript" })).toContainText(closingWords);
    await reviewClose.click();
    await expect(reviewModal).toBeHidden();
    await expect(transcript).toBeVisible();
    await expect(transcript).toContainText(closingWords);
    await expect
      .poll(() =>
        dashboard.evaluate(() => {
          const aside = document.querySelector<HTMLElement>('aside[aria-label="Live voice transcript"]')!;
          return {
            bottomAtLeastNonDialogBase: parseFloat(getComputedStyle(aside).bottom) >= 48,
            maxHeightProp: aside.style.getPropertyValue("--vt-inbox-max-height"),
            backdropClearance:
              document.querySelector<HTMLElement>(".modal-backdrop")?.style.getPropertyValue("--vt-inbox-clearance") ?? "",
            rootClearance: document.documentElement.style.getPropertyValue("--vt-inbox-clearance"),
          };
        }),
      )
      .toEqual({
        bottomAtLeastNonDialogBase: true,
        maxHeightProp: "",
        backdropClearance: "",
        rootClearance: "",
      });
  } finally {
    listener.stop();
  }
});

test("final-bundle approval with typed context records approval while text alone answers without approving", async ({
  dashboard,
  daemon,
}) => {
  await setDirectAnswersFlag(daemon, true);
  const { post, save, ask: askBundle } = await finalBundle(daemon);

  // Revision 1: submit direct free-form text alone (no Approve final bundle radio selected).
  // The review is answered, and publication must refuse because no bundle approval was recorded.
  const rev1 = await save(0, "Documentation plan");
  const review1 = await askBundle(rev1.manifest.planId, 1);

  let inbox = await openInbox(dashboard);
  const directBox = inbox.getByRole("textbox", {
    name: "Your answer: Approve this complete, exact plan bundle for publication?",
  });
  await directBox.fill("Add a rollback section before final approval.");
  await inbox.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(inbox).toBeHidden();

  const answered1 = await api<{
    status: string;
    response: string | null;
    selections: Array<Record<string, unknown>> | null;
  }>(daemon, `/api/reviews/${encodeURIComponent(review1.id)}`);
  expect(answered1.status).toBe("answered");
  expect(answered1.selections).toEqual([
    {
      decisionId: "approve-final-bundle",
      selected: [],
      other: "Add a rollback section before final approval.",
    },
  ]);
  expect(answered1.response).toContain("Add a rollback section before final approval.");

  const refusedPublish = await post("/mcp/plans/publish", {
    repoSlot: "repo-01",
    planId: rev1.manifest.planId,
    revision: 1,
  });
  expect(refusedPublish.status, "text-only answer must refuse publication with 409").toBe(409);
  const refusalBody = (await refusedPublish.json()) as { error?: string };
  expect(refusalBody.error, "publication refusal must cite missing final-bundle approval").toContain(
    "Waiting for explicit human approval of this complete final bundle",
  );

  // Revision 2: select Approve final bundle AND type context in the unified textarea.
  // The payload keeps the context in `note`, and the daemon records the final-bundle approval.
  await save(1, "Documentation plan with rollback", rev1.manifest.planId);
  const review2 = await askBundle(rev1.manifest.planId, 2);

  inbox = await openInbox(dashboard);
  await inbox.getByRole("radio", { name: "Approve final bundle", exact: true }).check();
  const contextBox = inbox.getByRole("textbox", {
    name: "Optional context: Approve this complete, exact plan bundle for publication?",
  });
  await contextBox.fill("Ship right after the release notes PR merges.");
  await inbox.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(inbox).toBeHidden();

  const answered2 = await api<{
    status: string;
    response: string | null;
    selections: Array<Record<string, unknown>> | null;
  }>(daemon, `/api/reviews/${encodeURIComponent(review2.id)}`);
  expect(answered2.status).toBe("answered");
  expect(answered2.selections).toEqual([
    {
      decisionId: "approve-final-bundle",
      selected: ["approve"],
      other: null,
      note: "Ship right after the release notes PR merges.",
    },
  ]);
  expect(answered2.response).toContain("Ship right after the release notes PR merges.");

  const published = await post("/mcp/plans/publish", {
    repoSlot: "repo-01",
    planId: rev1.manifest.planId,
    revision: 2,
  });
  expect(published.status, await published.clone().text()).toBe(200);
});

test("product-issue confirmation stays selection-only while legacy request_input with allowOther false accepts text alone", async ({
  dashboard,
  daemon,
}) => {
  await setDirectAnswersFlag(daemon, true);
  await dispatch(dashboard, daemon);

  // Selection-only product-issue confirmation (owns `product-issue-publication`).
  const confirmId = await ask(daemon, {
    kind: "input",
    title: "Report product issue: Example bug",
    body: "# Public GitHub issue preview\n\nConfirm publication.",
    decisions: [
      {
        id: "product-issue-publication",
        question: "Publish this public issue to teamupstart/mission-control?",
        options: [{ id: "submit-public-issue", label: "Submit public issue" }],
      },
    ],
  });

  // Legacy request_input with `allowOther: false` (owns `q`).
  const legacyAskId = await ask(daemon, {
    kind: "input",
    title: "Which linter should run?",
    body: "Which linter should run?",
    decisions: [
      {
        id: "q",
        question: "Which linter should run?",
        allowOther: false,
        options: [
          { id: "o0", label: "ESLint" },
          { id: "o1", label: "Oxlint" },
        ],
      },
    ],
  });

  const inbox = await openInbox(dashboard);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });

  // Product-issue confirmation: renders no free-form textarea and requires selecting the option.
  await list.getByRole("option", { name: /Report product issue: Example bug/ }).click();
  await expect(pane.locator("textarea.decision-other")).toHaveCount(0);
  const confirmSubmit = pane.getByRole("button", { name: "Submit" });
  await expect(confirmSubmit).toBeDisabled();
  await pane.getByRole("radio", { name: "Submit public issue", exact: true }).check();
  await expect(confirmSubmit).toBeEnabled();
  await confirmSubmit.click();

  const confirmResult = await agentResult(daemon, confirmId);
  expect(confirmResult.status).toBe("answered");
  expect(confirmResult.selections).toEqual([
    { decisionId: "product-issue-publication", selected: ["submit-public-issue"], other: null },
  ]);

  // Legacy request_input with allowOther: false still allows direct multiline free-form text alone.
  const legacyBox = pane.getByRole("textbox", { name: "Your answer: Which linter should run?" });
  await expect(legacyBox).toBeVisible();
  const legacySubmit = pane.getByRole("button", { name: "Submit" });
  await expect(legacySubmit).toBeDisabled();
  await legacyBox.fill("Run oxlint on changed files only.");
  await expect(legacySubmit).toBeEnabled();
  await legacySubmit.click();
  await expect(inbox).toBeHidden();

  const legacyResult = await agentResult(daemon, legacyAskId);
  expect(legacyResult.status).toBe("answered");
  expect(legacyResult.selections).toEqual([
    { decisionId: "q", selected: [], other: "Run oxlint on changed files only." },
  ]);
  expect(legacyResult.response).toContain("Other: Run oxlint on changed files only.");
});
