import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Frame, Locator, Page } from "@playwright/test";
import { expect } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { beSpeaker } from "../fixtures/voice.ts";
import { downloadSpeakerVoices, openSpokenRepliesSection } from "../fixtures/voice-settings.ts";
import { enable as enableReplies, test } from "../fixtures/voice-replies.ts";
import { connect as connectMcp } from "../fixtures/session-control.ts";
import { requestInputReview } from "../../src/shared/request-input.ts";
import { titleLine } from "../../src/shared/title.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * Verifies that representative Inbox submissions (questions, plan decisions, reports, filed
 * replies, and session-control requests) render descriptive Markdown links as usable clickable
 * external links while neutralizing `javascript:` links without reloading the dashboard and
 * keeping list rows readable. Broader unsafe-scheme blocking (`data:`, `file:`, `vbscript:`) is
 * covered by the focused unit tests.
 */

const EVIDENCE = artifactsDir("inbox-external-links");

async function capture(target: Locator, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  if (process.env.MC_E2E_CAPTURE_ONLY && process.env.MC_E2E_CAPTURE_ONLY !== name) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-external-links/${name}.png`);
}

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

const HELD_TURN = "E2E_HOLD_TURN_UNTIL_RELEASED";

async function dispatch(daemon: DaemonHandle, intent = "verify inbox external links", expectedState: "idle" | "working" = "idle"): Promise<Session> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo,
    title: "Verify Inbox external links",
    intent,
    kind: "ship",
    agent: "claude",
    runtime: "sdk",
    workflowId: null,
  });
  let session!: Session;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe(expectedState);
  return session;
}

async function openInbox(page: Page, buttonName: "to answer" | "to read" = "to answer"): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const button = page.getByRole("button", { name: buttonName });
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await expectContentClearsBorder(inbox);
  return inbox;
}

async function expectBlockedLinkDoesNotReload(page: Page, link: Locator): Promise<void> {
  await expect(link).toHaveAttribute("href", "");
  const sentinel = `no-reload-${Math.random().toString(36).slice(2)}`;
  let mainFrameNavigations = 0;
  const onNav = (frame: Frame) => {
    if (frame === page.mainFrame()) mainFrameNavigations += 1;
  };
  page.on("framenavigated", onNav);
  try {
    await page.evaluate((token) => {
      const w = window as unknown as Record<string, unknown>;
      w.__mcNoReload = token;
      w.__mcLastBlockedClick = null;
      window.addEventListener("click", (ev) => {
        w.__mcLastBlockedClick = ev;
      }, { capture: true, once: true });
    }, sentinel);
    await link.click();
    const state = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const ev = w.__mcLastBlockedClick as Event | null;
      return {
        token: w.__mcNoReload,
        prevented: ev ? ev.defaultPrevented : null,
      };
    });
    expect(state.prevented).toBe(true);
    expect(mainFrameNavigations).toBe(0);
    expect(state.token).toBe(sentinel);
  } finally {
    page.off("framenavigated", onNav);
  }
}

test("questions, plan decisions, reports, replies and session-control requests render clickable safe external links in the Inbox", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.context().route(/^https:\/\/(?:github\.com\/example|docs\.example\.com|ci\.example\.com)\//, (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>External Fixture</title><p>ok</p>" }),
  );
  await enableReplies(daemon);
  const speaker = await beSpeaker(daemon);
  try {
    await openSpokenRepliesSection(page, "Announcements", daemon.baseURL);
    await downloadSpeakerVoices(page);
    await page.goto(page.url().split("#")[0] + "#/fleet");

    const voiceCfg = await fetch(`${daemon.baseURL}/api/voice/config`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spokenReplies: { completionAcknowledgment: true, replyFiling: "always", replyScope: "all" },
      }),
    });
    expect(voiceCfg.status, await voiceCfg.clone().text()).toBe(200);

    const session = await dispatch(daemon);

    // File a representative linked written reply through the supported reply pipeline: send a real
    // operator request to the session, let the fake agent call MCP `spoken_reply` with natural
    // spoken takeaway and Markdown-linked written answer, and let the daemon attribute and file it.
    const replyText = "CI passed on [PR #88](https://github.com/example/repo/pull/88). Full logs are in [Build #880](https://ci.example.com/builds/880); ignore [bad reply link](javascript:alert(3)).";
    const replyPayload = JSON.stringify({
      writtenAnswer: replyText,
      takeaway: "CI passed on pull request eighty eight.",
    });
    const sendRes = await fetch(`${daemon.baseURL}/api/sessions/${encodeURIComponent(session.id)}/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `E2E_SPOKEN_REPLY:${replyPayload}`, submit: true }),
    });
    expect(sendRes.status, await sendRes.clone().text()).toBe(200);
    await expect(page.locator("button.pulse-seg", { hasText: "to read" }).locator(".pulse-n")).toHaveText("1", { timeout: 30_000 });

  // Dispatch a session with a held turn so `QuestionStatus` renders `Meanwhile` live on the question card.
  const busy = await dispatch(daemon, `${HELD_TURN} keep monitoring CI`, "working");

  // 1. Question (`request_input` shape) with Markdown links in question, context, option detail, and Meanwhile line, plus a blocked link.
  const questionAsk = requestInputReview({
    question: "Should we merge [PR #42](https://github.com/example/repo/pull/42) before cutting the release?",
    context: "Checks passed on [PR #42](https://github.com/example/repo/pull/42). See [Release checklist](https://docs.example.com/release) and ignore [bad link](javascript:alert(1)).",
    options: [
      {
        label: "Merge now",
        detail: "Follows [Issue #18](https://github.com/example/repo/issues/18) and ships cleanly; ignores [unsafe](javascript:alert(2)).",
        recommended: true,
      },
      { label: "Wait for next train", detail: "Keeps the current cut frozen." },
    ],
  });
  const qRes = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {},
      cwd: busy.cwd,
      sessionId: busy.id,
      kind: questionAsk.kind,
      title: questionAsk.title,
      ...(questionAsk.question ? { question: questionAsk.question } : {}),
      ...(questionAsk.bodyIsContext ? { bodyIsContext: true } : {}),
      body: questionAsk.body,
      decisions: questionAsk.decisions,
      meanwhile: "Monitoring [CI pipeline #45](https://ci.example.com/pipelines/45)",
      snoozable: true,
      asyncCapable: true,
    }),
  });
  expect(qRes.status, await qRes.clone().text()).toBe(200);

  // 2. Plan decisions (`request_plan_decisions`) with links in plan body, decision question, and option detail (including multi-line and code-span bracket labels).
  const pRes = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {},
      cwd: busy.cwd,
      sessionId: busy.id,
      kind: "plan-decisions",
      title: "Migration rollout plan",
      body: "## Context\n\nFollows [RFC #7](https://docs.example.com/rfc/7) and [Migration PR #101](https://github.com/example/repo/pull/101).",
      decisions: [{
        id: "rollout",
        question: "Which rollout schedule from [RFC #7](<https://docs.example.com/rfc/7>) should we use?",
        options: [
          {
            id: "staged",
            label: "Staged rollout",
            detail: 'Matches [Runbook](https://docs.example.com/runbook?version=2&amp;format=json "Rollout steps") and [API guide](\nhttps://docs.example.com/api) with lower blast radius.',
            recommended: true,
          },
          {
            id: "direct",
            label: "Single cutover",
            detail: "Faster, higher risk; see [Read the `]` syntax guide](https://docs.example.com/syntax) and [API ref][ref].\n\n[ref]: https://docs.example.com/ref",
          },
        ],
        allowOther: true,
      }],
      asyncCapable: true,
    }),
  });
  expect(pRes.status, await pRes.clone().text()).toBe(200);

  // 3. Report (`post_report`) with a title-only Markdown link, Markdown links in body, and an attached URL.
  const rRes = await fetch(`${daemon.baseURL}/mcp/reports`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {},
      cwd: busy.cwd,
      sessionId: busy.id,
      title: "CI diagnosis for [PR #92](https://github.com/example/repo/pull/92)",
      body: "Root cause tracked in [Issue #90](https://github.com/example/repo/issues/90). Fix opened in [PR #91](https://github.com/example/repo/pull/91).",
      url: "https://github.com/example/repo/pull/91",
    }),
  });
  expect(rRes.status, await rRes.clone().text()).toBe(200);

  // 4. Pre-v157 legacy open-ended question (no `question` field or `decisions`) whose first
  // paragraph clips `title`, second paragraph holds a descriptive link, and third paragraph holds
  // separate context, parked in Snoozed so we can verify inert snoozed preview + Answer now recovery.
  const legacyPara1 =
    "This legacy first paragraph has enough plain prose to clip the stored title boundary cleanly.";
  const legacyTitle = titleLine(legacyPara1);
  expect(legacyTitle.endsWith("…")).toBe(true);
  const legacyRes = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {},
      cwd: busy.cwd,
      sessionId: busy.id,
      kind: "input",
      title: legacyTitle,
      body:
        `${legacyPara1}\n\n` +
        "Should we follow [Legacy PR #77](https://github.com/example/repo/pull/77)?\n\n" +
        "LEGACY_SEPARATE_CONTEXT_SECRET",
      snoozable: true,
      asyncCapable: true,
    }),
  });
  expect(legacyRes.status, await legacyRes.clone().text()).toBe(200);
  const legacyCreated = await legacyRes.json() as { id: string };
  const snoozeRes = await fetch(`${daemon.baseURL}/api/reviews/${encodeURIComponent(legacyCreated.id)}/snooze`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ delay: "2h", meanwhile: { mode: "hold" } }),
  });
  expect(snoozeRes.status, await snoozeRes.clone().text()).toBe(200);

  // Wait for Inbox items to hydrate.
  await expect(page.locator("button.pulse-seg", { hasText: "to answer" }).locator(".pulse-n")).toHaveText("2", { timeout: 30_000 });
  await expect(page.locator("button.pulse-seg", { hasText: "to read" }).locator(".pulse-n")).toHaveText("2", { timeout: 30_000 });

  const inbox = await openInbox(page, "to answer");
  const list = inbox.getByRole("listbox", { name: "Inbox items" });

  // Verify sidebar rows show clean descriptive labels without raw Markdown URL syntax.
  const questionRow = list.getByRole("option", { name: /Should we merge PR #42/ });
  await expect(questionRow).toBeVisible();
  await expect(questionRow).not.toContainText("https://github.com");

  // --- Check 1: Question (`request_input`) ---
  await questionRow.click();
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const questionParagraph = pane.locator(".review-content p", {
    hasText: "Should we merge PR #42 before cutting the release?",
  });
  await expect(questionParagraph).toBeVisible();
  const prLink = questionParagraph.getByRole("link", { name: "PR #42" });
  await expect(prLink).toHaveAttribute("href", "https://github.com/example/repo/pull/42");
  await expect(prLink).toHaveAttribute("target", "_blank");
  await expect(prLink).toHaveAttribute("rel", /noopener/);
  await expect(prLink).toHaveAttribute("rel", /noreferrer/);

  const contextParagraph = pane.locator(".review-content p", {
    hasText: "Checks passed on PR #42.",
  });
  await expect(contextParagraph.getByRole("link", { name: "PR #42" })).toHaveAttribute(
    "href",
    "https://github.com/example/repo/pull/42",
  );
  const checklistLink = contextParagraph.getByRole("link", { name: "Release checklist" });
  await expect(checklistLink).toHaveAttribute("href", "https://docs.example.com/release");

  // Live question card's `QuestionStatus` renders a clickable link inside its `Meanwhile` line.
  const meanwhile = pane.locator(".review-wait-meanwhile");
  await expect(meanwhile).toBeVisible();
  await expect(meanwhile.getByRole("link", { name: "CI pipeline #45" })).toHaveAttribute(
    "href",
    "https://ci.example.com/pipelines/45",
  );

  // Option detail link opens the destination in a new tab and does NOT toggle the enclosing radio button!
  const issueLink = pane.getByRole("link", { name: "Issue #18" });
  await expect(issueLink).toHaveAttribute("target", "_blank");
  const mergeRadio = pane.getByRole("radio", { name: /Merge now/ });
  await expect(mergeRadio).not.toBeChecked();
  const [popup] = await Promise.all([
    page.waitForEvent("popup"),
    issueLink.click(),
  ]);
  await expect(popup).toHaveURL("https://github.com/example/repo/issues/18");
  await popup.close();
  await expect(mergeRadio).not.toBeChecked();

  // Unsafe `javascript:` link is neutralized in WorkspaceAnchor (QuestionBody) without reloading the dashboard, and in option detail.
  const blockedInBody = pane.locator("a", { hasText: "bad link" });
  await expectBlockedLinkDoesNotReload(page, blockedInBody);
  await expect(pane.locator('a[href^="javascript:"]')).toHaveCount(0);
  await expect(pane).toContainText("ignores unsafe.");
  await capture(inbox, "01-question-links", page);

  // --- Check 2: Plan decisions (`request_plan_decisions`) ---
  await list.getByRole("option", { name: /Migration rollout plan/ }).click();
  await expect(pane.getByRole("link", { name: "Migration PR #101" })).toHaveAttribute("href", "https://github.com/example/repo/pull/101");
  const rfcLinks = pane.getByRole("link", { name: "RFC #7" });
  await expect(rfcLinks).toHaveCount(2); // one in plan body, one in decision question legend
  await expect(rfcLinks.nth(1)).toHaveAttribute("href", "https://docs.example.com/rfc/7");
  await expect(pane.getByRole("link", { name: "Runbook" })).toHaveAttribute("href", "https://docs.example.com/runbook?version=2&format=json");
  await expect(pane.getByRole("link", { name: "API guide" })).toHaveAttribute("href", "https://docs.example.com/api");
  await expect(pane.getByRole("link", { name: "Read the ] syntax guide" })).toHaveAttribute("href", "https://docs.example.com/syntax");
  await expect(pane.getByRole("link", { name: "API ref" })).toHaveAttribute("href", "https://docs.example.com/ref");
  await expect(pane).not.toContainText("[ref]:");
  await expect(pane).not.toContainText("<https://");
  await expect(pane).not.toContainText("Rollout steps");
  await capture(inbox, "02-plan-decisions-links", page);

  // --- Check 3: Reply (`voice_replies`) ---
  const replyRow = list.getByRole("option", { name: /CI passed on PR #88/ });
  await expect(replyRow).toBeVisible();
  await expect(replyRow).not.toContainText("https://github.com");
  await replyRow.click();
  await expect(pane.getByRole("link", { name: "PR #88" })).toHaveAttribute("href", "https://github.com/example/repo/pull/88");
  await expect(pane.getByRole("link", { name: "Build #880" })).toHaveAttribute("href", "https://ci.example.com/builds/880");
  // Unsafe `javascript:` link in ReplyCard exercises the non-workspace Markdown anchor renderer without reloading the dashboard.
  await expectBlockedLinkDoesNotReload(page, pane.locator("a", { hasText: "bad reply link" }));
  await expect(pane.locator('a[href^="javascript:"]')).toHaveCount(0);
  // Up Next preview shows the linked-title report's descriptive label without raw Markdown or URL.
  const upNextTitle = pane.locator(".inbox-split-upnext-title", { hasText: "CI diagnosis for PR #92" });
  await expect(upNextTitle).toBeVisible();
  await expect(upNextTitle).toHaveText("CI diagnosis for PR #92");
  await capture(inbox, "06-filed-reply-links", page);

  // --- Check 4: Report (`post_report`) ---
  const reportRow = list.getByRole("option", { name: /CI diagnosis for PR #92/ });
  await expect(reportRow).toBeVisible();
  await expect(reportRow).not.toContainText("https://github.com");
  await reportRow.click();
  await expect(pane.getByRole("link", { name: "PR #92" })).toHaveAttribute("href", "https://github.com/example/repo/pull/92");
  await expect(pane.getByRole("link", { name: "Issue #90" })).toHaveAttribute("href", "https://github.com/example/repo/issues/90");
  await expect(pane.getByRole("link", { name: "PR #91" })).toHaveAttribute("href", "https://github.com/example/repo/pull/91");
  await expect(pane.getByRole("link", { name: "https://github.com/example/repo/pull/91" })).toHaveAttribute("href", "https://github.com/example/repo/pull/91");
  await capture(inbox, "04-report-links", page);

  // --- Check 5: Ambiguous clipped legacy snoozed question -> Answer now restores its original link ---
  const legacySnoozedRow = list
    .getByRole("group", { name: "Snoozed" })
    .getByRole("option")
    .filter({ hasText: "This legacy first paragraph" });
  await expect(legacySnoozedRow).toBeVisible();
  await legacySnoozedRow.click();

  const snoozedCard = pane.getByRole("region", { name: `Snoozed: ${legacyTitle}` });
  await expect(snoozedCard).toBeVisible();
  const snoozedPreview = snoozedCard.locator(".inbox-snoozed-question");
  await expect(snoozedPreview).toHaveText(legacyTitle);
  await expect(snoozedPreview.locator("a")).toHaveCount(0);
  await expect(snoozedCard).not.toContainText("LEGACY_SEPARATE_CONTEXT_SECRET");

  // Answer now is the snoozed question's dialog default, so the keyboard presses it.
  const answerNow = snoozedCard.getByRole("button", { name: "Answer now" });
  await expect.soft(answerNow).toHaveAttribute("data-dialog-default", "true");
  await test.step("Cmd+Enter presses the snoozed question's Answer now: the question reopens in To answer", async () => {
    await answerNow.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(list.getByRole("option").filter({ hasText: "This legacy first paragraph" })).toBeVisible({ timeout: 10_000 });
  });

  // After waking, select the reopened question in the active list and verify its full descriptive link.
  const reopenedRow = list.getByRole("option").filter({ hasText: "This legacy first paragraph" });
  await expect(reopenedRow).toBeVisible({ timeout: 10_000 });
  await reopenedRow.click();
  const legacyLink = pane.getByRole("link", { name: "Legacy PR #77" });
  await expect(legacyLink).toHaveAttribute("href", "https://github.com/example/repo/pull/77");
  await expect(legacyLink).toHaveAttribute("target", "_blank");
  await expect(legacyLink).toHaveAttribute("rel", /noopener/);
  await expect(legacyLink).toHaveAttribute("rel", /noreferrer/);
  await capture(inbox, "05-legacy-question-recovered", page);

  // --- Check 6: Session-control request (`request_session_control`) reason links ---
  const controlClient = await connectMcp(daemon, session);
  try {
    const controlAsked = controlClient.callTool({
      name: "request_session_control",
      arguments: {
        reason: "Need to inspect [Runbook #55](https://docs.example.com/runbook/55) and coordinate [PR #56](https://github.com/example/repo/pull/56); ignore [bad control link](javascript:alert(4)).",
      },
    }, undefined, { timeout: 60_000 });

    const controlRow = list
      .getByRole("group", { name: "Session control requests" })
      .getByRole("option")
      .first();
    await expect(controlRow).toBeVisible({ timeout: 15_000 });
    await controlRow.click();

    const controlCard = pane.getByRole("region", { name: "Session control request" });
    await expect(controlCard).toBeVisible();
    const runbookLink = controlCard.getByRole("link", { name: "Runbook #55" });
    await expect(runbookLink).toHaveAttribute("target", "_blank");
    await expect(runbookLink).toHaveAttribute("rel", /noopener/);
    await expect(runbookLink).toHaveAttribute("rel", /noreferrer/);
    const [controlPopup] = await Promise.all([
      page.waitForEvent("popup"),
      runbookLink.click(),
    ]);
    await expect(controlPopup).toHaveURL("https://docs.example.com/runbook/55");
    await controlPopup.close();

    await expect(controlCard.getByRole("link", { name: "PR #56" })).toHaveAttribute(
      "href",
      "https://github.com/example/repo/pull/56",
    );
    await expectBlockedLinkDoesNotReload(page, controlCard.locator("a", { hasText: "bad control link" }));
    await expect(controlCard.locator('a[href^="javascript:"]')).toHaveCount(0);
    await capture(inbox, "07-session-control-reason-links", page);

    await controlCard.getByRole("button", { name: "Decline", exact: true }).click();
    await expect(controlCard).toHaveCount(0);
    const controlResult = await controlAsked;
    expect(controlResult.isError).toBe(false);
  } finally {
    await controlClient.close();
  }
  } finally {
    await speaker.exit();
  }
});
