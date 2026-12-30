import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { beSpeaker } from "../fixtures/voice.ts";
import { openSpokenRepliesSection } from "../fixtures/voice-settings.ts";
import {
  confirmed,
  enable as enableVoiceReplies,
  heard,
  prepare as prepareVoiceReplySession,
  repliesGroup,
  replyState,
  send as sendVoiceReplyRequest,
  test as voiceRepliesTest,
} from "../fixtures/voice-replies.ts";
import type { ReportItem } from "../../src/shared/reports.ts";
import { SETTINGS_RESTORE_CONFIRMATION } from "../../src/shared/settings-backups.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * Focused Inbox Phase 1 (`focused-inbox`):
 *
 * - Live `focused-inbox` preview flag toggle across two windows without reload, plus rollback.
 * - Settings > Inbox volume controls, Written detail (Concise vs Detailed), shared Reply filing
 *   and retention shortening warning, blocked Voice prerequisites without enabling them, and
 *   legacy (`inbox-title-bar` off) support.
 * - Individual Report safe previews (2-sentence Concise vs 5-sentence Detailed), separately
 *   surfaced Caveats and References, labeled overflow, and keyboard-accessible Show full text /
 *   Show preview that never marks items read.
 * - Inbox header "Inbox settings" link (in both title-bar and legacy modes) with "Return to Inbox"
 *   preserving active tab, selected entry, and unfinished draft.
 * - Separate Report writing style in `GET /mcp/reports/guidance` and `Settings > Reports` while
 *   keeping custom guidance and Spoken answer length independent.
 */

const EVIDENCE = artifactsDir("focused-inbox-phase1");

async function capture(target: Locator | Page, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  // eslint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/focused-inbox-phase1/${name}.png`);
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

async function setFlag(daemon: DaemonHandle, id: string, enabled: boolean): Promise<void> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");
}

async function startSession(daemon: DaemonHandle, name: string): Promise<Session> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo,
    title: name,
    intent: name.toLowerCase(),
    kind: "ship",
    agent: "claude",
    runtime: "sdk",
    workflowId: null,
  });
  let session: Session | undefined;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id);
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  await api(daemon, `/api/sessions/${encodeURIComponent(session!.id)}/rename`, { name });
  return { ...session!, name };
}

async function postReport(daemon: DaemonHandle, cwd: string, title: string, body: string): Promise<ReportItem> {
  const res = await fetch(`${daemon.baseURL}/mcp/reports`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, cwd, title, body }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json() as { report: ReportItem }).report;
}

async function mcpGuidance(daemon: DaemonHandle): Promise<{ guidance: string; style?: string }> {
  const res = await fetch(`${daemon.baseURL}/mcp/reports/guidance`, {
    headers: { "x-harness-token": token(daemon) },
  });
  expect(res.status).toBe(200);
  return await res.json() as { guidance: string; style?: string };
}

test("Focused Inbox Phase 1: live controls across two windows, safe previews, return path, retention warning, legacy mode, and rollback", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);

  // Start with inbox-title-bar on and voice flags on, focused-inbox off.
  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "voice", true);
  await setFlag(daemon, "voice-spoken-replies", true);
  await setFlag(daemon, "voice-inbox-replies", true);
  await setFlag(daemon, "report-briefs", false);
  await setFlag(daemon, "reply-briefs", false);
  await setFlag(daemon, "inbox-settings-hub", false);
  await setFlag(daemon, "focused-inbox", false);

  // Seed a session and two eligible Reports so return-to-Inbox restoration is distinct from default selection.
  const session = await startSession(daemon, "Parser Audit");
  const reportBody = [
    "Completed the parser refactor and updated all call sites.",
    "Unit tests pass across the core suite with zero regressions.",
    "Formatting rules now preserve comments across rounds.",
    "Review [Runbook](https://example.com/runbook?env=prod&amp;mode=verify) and the pull request at https://example.com/pr/108 and inspect `src/server/parser.ts`.",
    "Additional telemetry checks confirm throughput improved across large worktrees in `src/server/index.ts`.",
    "However, the nightly migration check failed with a timeout and needs manual verification.",
    "Warning: the staging replay job skipped two archived shards and requires retry.",
    "Caveat: legacy fixtures under `test/fixtures/parser.json` remain unverified until staging finishes.",
    "Blocked: sign-off on https://example.com/pr/109 waits on the database freeze window.",
    "Caution: fifth-caveat-sentinel cleanup waits on manual archival.",
    "",
    "```ts",
    "// [CodeLink](https://example.com/in-code)",
    "export const parsed = true;",
    "```",
  ].join("\n");
  await postReport(
    daemon,
    session.cwd,
    "Release checklist ready",
    "Release checklist is green. All required build checks passed.",
  );
  await postReport(daemon, session.cwd, "Parser audit ready", reportBody);

  // With focused-inbox off, MCP guidance has no style field and Inbox shows full Markdown with no Inbox settings link.
  expect((await mcpGuidance(daemon)).style).toBeUndefined();

  const peer = await page.context().newPage();
  try {
    await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
    await peer.goto(`${daemon.baseURL}/#/settings/inbox`);
    await expect(peer.getByRole("region", { name: "Effective Inbox rules" })).toHaveCount(0);

    // Enable Focused Inbox from Settings > Feature flags and observe live appearance in the peer window.
    // It ships on by default, so its switch is under Advanced.
    await page.getByRole("button", { name: /Advanced/, expanded: false }).click();
    await page.getByRole("button", { name: "Focused Inbox: off" }).click();
    await expect(page.getByRole("button", { name: "Focused Inbox: on" })).toBeVisible();
    await expect(peer.getByRole("region", { name: "Effective Inbox rules" })).toBeVisible();
    await expect(peer.getByRole("radio", { name: "Concise" })).toBeChecked();
    await expect(peer.getByText("Running sessions keep their Report guidance.")).toBeVisible();
    await capture(peer, "settings-inbox-focused", peer);

    // Stale-window retention guard: while page has a delayed voice-config refresh (still showing 7),
    // peer raises retention to 30; entering 14 in page would shorten relative to the daemon's 30,
    // so the daemon refuses (409 retention_changed), page refreshes to 30 and prompts before shortening.
    await page.goto(`${daemon.baseURL}/#/settings/inbox`);
    const pageRetention = page.getByLabel("Keep replies for (days)");
    await expect(pageRetention).toHaveValue("7");

    let holdStaleReads = true;
    const stalePolls: Array<() => Promise<void>> = [];
    await page.route("**/api/voice/config", async (route) => {
      if (holdStaleReads && route.request().method() === "GET") {
        await new Promise<void>((resolve) => {
          stalePolls.push(async () => {
            await route.continue().catch(() => undefined);
            resolve();
          });
        });
        return;
      }
      await route.continue();
    });

    const retention = peer.getByLabel("Keep replies for (days)");
    const readRetentionDays = async () =>
      (await api<{ config: { spokenReplies: { replyRetentionDays: number } } }>(daemon, "/api/voice/config"))
        .config.spokenReplies.replyRetentionDays;

    await retention.fill("30");
    await retention.press("Enter");
    await expect.poll(readRetentionDays).toBe(30);
    await expect(pageRetention).toHaveValue("7");

    await pageRetention.fill("14");
    await pageRetention.press("Enter");
    await expect(page.getByRole("alert")).toContainText("Shortening retention from 30 to 14 days immediately");
    expect(await readRetentionDays()).toBe(30);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(pageRetention).toHaveValue("30");
    expect(await readRetentionDays()).toBe(30);

    holdStaleReads = false;
    await page.unroute("**/api/voice/config");
    for (const release of stalePolls) await release();

    // Reset back to 7 via daemon, then verify live reclassification: if page opens a shortening
    // warning (7 -> 3) and peer lowers live retention to 1, page retires its deletion warning
    // instead of offering "Shortening retention from 1 to 3 days".
    await api(daemon, "/api/voice/config", { spokenReplies: { replyRetentionDays: 7 } }, "PUT");
    await expect(retention).toHaveValue("7");
    await expect(pageRetention).toHaveValue("7");

    await pageRetention.fill("3");
    await pageRetention.press("Enter");
    await expect(page.getByRole("alert")).toContainText("Shortening retention from 7 to 3 days immediately");

    await retention.fill("1");
    await retention.press("Enter");
    await peer.getByRole("button", { name: "Shorten retention" }).click();
    await expect.poll(readRetentionDays).toBe(1);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Shorten retention" })).toHaveCount(0);
    await expect(pageRetention).toHaveValue("1");

    // Reset back to 7 via daemon for the single-window shortening and validation checks below.
    await api(daemon, "/api/voice/config", { spokenReplies: { replyRetentionDays: 7 } }, "PUT");
    await expect(retention).toHaveValue("7");
    await expect(pageRetention).toHaveValue("7");

    // Retention shortening warning: Cancel keeps 7; Shorten retention commits 3 and syncs to page.
    await retention.fill("3");
    await retention.press("Enter");
    await expect(peer.getByRole("alert")).toContainText("Shortening retention from 7 to 3 days immediately");
    await peer.getByRole("button", { name: "Cancel" }).click();
    await expect(peer.getByLabel("Keep replies for (days)")).toHaveValue("7");

    await retention.fill("3");
    await retention.press("Enter");
    await peer.getByRole("button", { name: "Shorten retention" }).click();
    await expect(page.getByLabel("Keep replies for (days)")).toHaveValue("3");

    // Retention validation: equal value (3) triggers no shortening confirmation, and out-of-range
    // or in-range fractional values (0, 31, 3.5) show the whole-number error and preserve 3.

    // Re-enter the equal value (3) after a live change so saveDays evaluates `3 < 3` without prompting.
    await retention.fill("4");
    await retention.fill("3");
    await retention.press("Enter");
    await expect(peer.getByRole("button", { name: "Shorten retention" })).toHaveCount(0);
    await expect(peer.getByRole("alert")).toHaveCount(0);
    await expect(page.getByLabel("Keep replies for (days)")).toHaveValue("3");
    expect(await readRetentionDays()).toBe(3);

    for (const invalid of ["0", "31", "3.5"]) {
      await retention.fill(invalid);
      await retention.press("Enter");
      await expect(peer.getByRole("alert")).toContainText("Keep replies for a whole number of days from 1 to 30.");
      await expect(peer.getByRole("button", { name: "Shorten retention" })).toHaveCount(0);
      await expect(page.getByLabel("Keep replies for (days)")).toHaveValue("3");
      expect(await readRetentionDays()).toBe(3);
    }

    // Increasing retention to the adjacent valid upper endpoint (30 > 3) saves directly with no shortening prompt.
    await retention.fill("30");
    await retention.press("Enter");
    await expect(peer.getByRole("button", { name: "Shorten retention" })).toHaveCount(0);
    await expect(peer.getByRole("alert")).toHaveCount(0);
    await expect(page.getByLabel("Keep replies for (days)")).toHaveValue("30");
    expect(await readRetentionDays()).toBe(30);

    // Adjacent valid lower endpoint (1 < 30) triggers the shortening prompt and saves once confirmed.
    await retention.fill("1");
    await retention.press("Enter");
    await expect(peer.getByRole("alert")).toContainText("Shortening retention from 30 to 1 day immediately");
    await peer.getByRole("button", { name: "Shorten retention" }).click();
    await expect(page.getByLabel("Keep replies for (days)")).toHaveValue("1");
    expect(await readRetentionDays()).toBe(1);

    // Verify MCP guidance includes concise style while preserving custom guidance.
    const conciseGuidance = await mcpGuidance(daemon);
    expect(conciseGuidance.style).toContain("two short sentences");
    expect(conciseGuidance.style).toContain("replaces");

    // Title-bar Reports visibility control from Settings > Inbox: turning Reports off hides rows and
    // unread count without marking read; turning it back on restores the same unread Reports.
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await expect(page.getByRole("button", { name: "Inbox, 0 to answer, 2 items to read" })).toBeVisible();
    await peer.getByRole("checkbox", { name: "Reports" }).uncheck();
    await expect(page.getByRole("button", { name: "Inbox, 0 to answer" })).toBeVisible();
    await page.getByRole("button", { name: "Inbox, 0 to answer" }).click();
    const hiddenInbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(hiddenInbox.getByRole("option", { name: /Parser audit ready/ })).toHaveCount(0);
    await expect(hiddenInbox.getByRole("option", { name: /Release checklist ready/ })).toHaveCount(0);
    await hiddenInbox.getByRole("button", { name: /Close/ }).click();

    await peer.getByRole("checkbox", { name: "Reports" }).check();
    await expect(page.getByRole("button", { name: "Inbox, 0 to answer, 2 items to read" })).toBeVisible();

    // Open Inbox on page, verify Concise preview, Caveats, References, Show full text / Show preview (without marking read).
    await page.getByRole("button", { name: "Inbox, 0 to answer, 2 items to read" }).click();
    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(inbox).toBeVisible();
    await expectContentClearsBorder(inbox);

    await inbox.getByRole("tab", { name: /To read/ }).click();
    // Confirm the first Report is selected by default, then deliberately pick the nondefault entry.
    await expect(inbox.getByRole("option", { name: /Release checklist ready/ })).toHaveAttribute("aria-selected", "true");
    await inbox.getByRole("option", { name: /Parser audit ready/ }).click();
    await expect(inbox.getByRole("option", { name: /Parser audit ready/ })).toHaveAttribute("aria-selected", "true");

    const reportArticle = inbox.getByRole("article", { name: /Report: Parser audit ready/ });
    await expect(reportArticle).toContainText("Completed the parser refactor");
    // Omitted third sentence and fifth caveat (beyond the 4-caveat cap) must be absent while collapsed.
    await expect(reportArticle).not.toContainText("Formatting rules now preserve comments across rounds.");
    await expect(reportArticle).not.toContainText("fifth-caveat-sentinel");
    await expect(reportArticle.getByRole("region", { name: "Exceptions and caveats" })).toContainText("nightly migration check failed");
    const refsRegion = reportArticle.getByRole("region", { name: "References" });
    await expect(refsRegion.getByRole("link", { name: "Runbook" })).toHaveAttribute(
      "href",
      "https://example.com/runbook?env=prod&mode=verify",
    );
    await expect(refsRegion).toContainText("https://example.com/pr/108");
    await expect(refsRegion).toContainText("src/server/parser.ts");
    await expect(refsRegion).not.toContainText("in-code");
    await expect(reportArticle).toContainText("Concise preview");
    await capture(inbox, "inbox-concise-preview", page);

    // Keyboard toggle Show full text -> Show preview -> Show full text: focus stays on the disclosure
    // button across both states, omitted sentence and fifth caveat appear only when expanded, and Report stays unread.
    const showFull = reportArticle.getByRole("button", { name: "Show full text" });
    await showFull.focus();
    await page.keyboard.press("Enter");
    await expect(reportArticle).toContainText("Formatting rules now preserve comments across rounds.");
    await expect(reportArticle).toContainText("fifth-caveat-sentinel");
    await expect(reportArticle).toContainText("export const parsed = true;");
    const showPreview = reportArticle.getByRole("button", { name: "Show preview" });
    await expect(showPreview).toBeVisible();
    await expect(showPreview).toBeFocused();
    await expect(reportArticle.getByRole("button", { name: "Mark read" })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(reportArticle).not.toContainText("Formatting rules now preserve comments across rounds.");
    await expect(reportArticle).not.toContainText("fifth-caveat-sentinel");
    await expect(reportArticle.getByRole("button", { name: "Show full text" })).toBeVisible();
    await expect(reportArticle.getByRole("button", { name: "Show full text" })).toBeFocused();

    // Seed a nondefault spoken answer length ("extended"), switch Written detail to Detailed in peer
    // window, and confirm open Inbox preview and MCP guidance update live while spoken answer length stays "extended".
    await api(daemon, "/api/voice/config", { spokenReplies: { answerLength: "extended" } }, "PUT");
    const readAnswerLength = async () =>
      (await api<{ config: { spokenReplies: { answerLength: string } } }>(daemon, "/api/voice/config"))
        .config.spokenReplies.answerLength;
    expect(await readAnswerLength()).toBe("extended");

    await peer.getByRole("radio", { name: "Detailed" }).click();
    await expect(reportArticle).toContainText("Detailed preview");
    await expect(reportArticle).toContainText("Formatting rules now preserve comments across rounds.");
    await expect.poll(async () => (await mcpGuidance(daemon)).style ?? "").toContain("five sentences");
    expect(await readAnswerLength()).toBe("extended");

    // Settings > Reports shows the active Detailed writing style while leaving custom guidance separate.
    // Keep Reports settings open with an unsaved guidance draft so a later live Written detail switch
    // verifies the style refreshes without overwriting the operator's edit.
    await peer.goto(`${daemon.baseURL}/#/settings/reports`);
    await expect(peer.getByText(/Writing style \(Detailed\):/)).toBeVisible();
    const unsavedGuidance = "Post a report whenever a database migration completes.";
    const guidanceBox = peer.getByRole("textbox", { name: "Report guidance" });
    await guidanceBox.fill(unsavedGuidance);
    await expect(guidanceBox).toHaveValue(unsavedGuidance);
    await expect(peer.getByRole("button", { name: "Save" })).toBeEnabled();

    // Draft a reply on the nondefault entry, scroll the detail pane to a nonzero offset, take the
    // Inbox settings detour, toggle Written detail live to verify Reports settings preserves the
    // unsaved guidance draft across style refreshes, then click Return to Inbox and verify tab,
    // nondefault selection, draft, scroll offset, and focus target are restored.
    const replyBox = reportArticle.getByRole("textbox");
    await replyBox.fill("Please retry the nightly migration check.");
    await page.setViewportSize({ width: 1280, height: 620 });
    const detailPane = inbox.getByRole("region", { name: "Selected item" });
    const scrollBefore = await detailPane.evaluate((el) => {
      const max = Math.max(0, el.scrollHeight - el.clientHeight);
      const target = Math.min(120, max);
      el.scrollTop = target;
      return el.scrollTop;
    });
    expect(scrollBefore).toBeGreaterThan(0);

    const inboxSettingsBtn = inbox.getByRole("button", { name: "Inbox settings" });
    await inboxSettingsBtn.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#\/settings\/inbox$/);
    await expect(page.getByRole("radio", { name: "Detailed" })).toBeChecked();

    // Live style refresh while peer remains open on Settings > Reports: style updates Concise -> Detailed
    // while both a nonempty unsaved draft and a cleared ("") draft over previously saved guidance stay intact.
    await page.getByRole("radio", { name: "Concise" }).click();
    await expect(peer.getByText(/Writing style \(Concise\):/)).toBeVisible();
    await expect(guidanceBox).toHaveValue(unsavedGuidance);
    await page.getByRole("radio", { name: "Detailed" }).click();
    await expect(peer.getByText(/Writing style \(Detailed\):/)).toBeVisible();
    await expect(guidanceBox).toHaveValue(unsavedGuidance);

    // Save the custom guidance, then clear the editor (empty string draft) and toggle Written detail again:
    // the live style refresh must update the style without refilling the cleared editor.
    await peer.getByRole("button", { name: "Save" }).click();
    await expect(peer.getByText("Saved. Sessions started from now on use this guidance.")).toBeVisible();
    await guidanceBox.fill("");
    await expect(guidanceBox).toHaveValue("");
    await page.getByRole("radio", { name: "Concise" }).click();
    await expect(peer.getByText(/Writing style \(Concise\):/)).toBeVisible();
    await expect(guidanceBox).toHaveValue("");
    await page.getByRole("radio", { name: "Detailed" }).click();
    await expect(peer.getByText(/Writing style \(Detailed\):/)).toBeVisible();
    await expect(guidanceBox).toHaveValue("");
    await peer.getByRole("button", { name: "Reset to default" }).click();
    await expect(peer.getByText("Reset. Sessions started from now on use the default guidance.")).toBeVisible();

    await page.getByRole("button", { name: /Return to Inbox/ }).first().click();

    const returnedInbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(returnedInbox).toBeVisible();
    await expect(returnedInbox.getByRole("tab", { name: /To read/ })).toHaveAttribute("aria-selected", "true");
    const returnedOption = returnedInbox.getByRole("option", { name: /Parser audit ready/ });
    await expect(returnedOption).toHaveAttribute("aria-selected", "true");
    await expect(returnedInbox.getByRole("option", { name: /Release checklist ready/ })).toHaveAttribute("aria-selected", "false");
    await expect(returnedInbox.getByRole("button", { name: "Inbox settings" })).toBeFocused();
    const returnedArticle = returnedInbox.getByRole("article", { name: /Report: Parser audit ready/ });
    await expect(returnedArticle.getByRole("textbox")).toHaveValue("Please retry the nightly migration check.");
    const scrollAfter = await returnedInbox.getByRole("region", { name: "Selected item" }).evaluate((el) => el.scrollTop);
    expect(scrollAfter).toBe(scrollBefore);

    // Return to Inbox with a saved null selection (empty To answer tab while Reports are available):
    // returning must restore the empty To answer view rather than falling back to the default Report.
    await returnedInbox.getByRole("tab", { name: /To answer/ }).click();
    await expect(returnedInbox.getByRole("tab", { name: /To answer/ })).toHaveAttribute("aria-selected", "true");
    await expect(returnedInbox.getByRole("option")).toHaveCount(0);
    await expect(returnedInbox.getByRole("article")).toHaveCount(0);
    await returnedInbox.getByRole("button", { name: "Inbox settings" }).click();
    await expect(page).toHaveURL(/#\/settings\/inbox$/);
    await page.getByRole("button", { name: /Return to Inbox/ }).first().click();

    const emptyReturnedInbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(emptyReturnedInbox).toBeVisible();
    await expect(emptyReturnedInbox.getByRole("tab", { name: /To answer/ })).toHaveAttribute("aria-selected", "true");
    await expect(emptyReturnedInbox.getByRole("tab", { name: /All/ })).toHaveAttribute("aria-selected", "false");
    await expect(emptyReturnedInbox.getByRole("option")).toHaveCount(0);
    await expect(emptyReturnedInbox.getByRole("article")).toHaveCount(0);
    await expect(emptyReturnedInbox.getByRole("region", { name: "Selected item" })).toContainText("You are all clear.");
    await expect(emptyReturnedInbox.getByRole("button", { name: "Inbox settings" })).toBeFocused();

    // Switch back to To read -> Parser audit ready for the narrow viewport check.
    await emptyReturnedInbox.getByRole("tab", { name: /To read/ }).click();
    await emptyReturnedInbox.getByRole("option", { name: /Parser audit ready/ }).click();
    await page.setViewportSize({ width: 1280, height: 800 });

    // Narrow viewport check (640px): Inbox settings and preview remain usable.
    await page.setViewportSize({ width: 640, height: 800 });
    await expect(emptyReturnedInbox.getByRole("button", { name: "Inbox settings" })).toBeVisible();
    await expect(emptyReturnedInbox.getByRole("article", { name: /Report: Parser audit ready/ }).getByRole("button", { name: "Show full text" })).toBeVisible();
    await capture(emptyReturnedInbox, "inbox-narrow-preview", page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await emptyReturnedInbox.getByRole("button", { name: /Close/ }).click();

    // Legacy mode (inbox-title-bar off) + Voice off: Inbox settings link still works, shows blocked
    // Voice prerequisites without enabling Voice, and toggling legacy reportsInInbox hides/restores the unread Reports.
    await setFlag(daemon, "inbox-title-bar", false);
    await setFlag(daemon, "voice", false);
    await peer.goto(`${daemon.baseURL}/#/fleet`);
    await expect(peer.getByRole("button", { name: /2 to read/i })).toBeVisible();
    await page.getByRole("button", { name: /2 to read/i }).click();
    const legacyInbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(legacyInbox.getByRole("button", { name: "Inbox settings" })).toBeVisible();
    await legacyInbox.getByRole("button", { name: "Inbox settings" }).click();
    await expect(page).toHaveURL(/#\/settings\/inbox$/);
    const legacyReportsToggle = page.getByRole("checkbox", { name: "Agent reports are listed in the inbox" });
    await expect(legacyReportsToggle).toBeChecked();
    await expect(page.getByText(/Reply filing is inactive because Voice addressing/)).toBeVisible();
    await expect(page.getByRole("radio", { name: "Detailed" })).toBeChecked();
    await capture(page, "settings-inbox-legacy-no-voice", page);

    await legacyReportsToggle.uncheck();
    await expect(page.getByRole("region", { name: "Effective Inbox rules" })).toContainText(
      "Hidden from Inbox without marking read; still saved in each conversation.",
    );
    await expect(peer.getByRole("button", { name: /to read/i })).toHaveCount(0);

    await legacyReportsToggle.check();
    await expect(peer.getByRole("button", { name: /2 to read/i })).toBeVisible();
    await peer.getByRole("button", { name: /2 to read/i }).click();
    const restoredLegacyInbox = peer.getByRole("dialog", { name: "Attention inbox" });
    await expect(restoredLegacyInbox.getByRole("option", { name: /Parser audit ready/ })).toBeVisible();
    await restoredLegacyInbox.getByRole("option", { name: /Parser audit ready/ }).click();
    const restoredLegacyArticle = restoredLegacyInbox.getByRole("article", { name: /Report: Parser audit ready/ });
    await expect(restoredLegacyArticle).toBeVisible();
    await expect(restoredLegacyArticle.getByRole("button", { name: "Mark read" })).toBeVisible();
    await restoredLegacyInbox.getByRole("button", { name: /Close/ }).click();

    // Live rollback: turning focused-inbox off restores legacy behavior without erasing saved writtenDetail.
    await setFlag(daemon, "inbox-title-bar", true);
    await setFlag(daemon, "focused-inbox", false);
    await expect(page.getByRole("region", { name: "Effective Inbox rules" })).toHaveCount(0);
    expect((await mcpGuidance(daemon)).style).toBeUndefined();

    // Re-enabling restores saved "Detailed" preference intact.
    await setFlag(daemon, "focused-inbox", true);
    await expect(page.getByRole("radio", { name: "Detailed" })).toBeChecked();
  } finally {
    await peer.close();
  }
});

test("Focused Inbox Phase 1: failed Written detail save reverts cleanly, and real backup restore updates an open dashboard and MCP guidance live", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);

  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "report-briefs", false);
  await setFlag(daemon, "reply-briefs", false);
  await setFlag(daemon, "inbox-settings-hub", false);

  // 1. Overlapping Written detail + category save: hold the Written detail PUT pending, assert
  //    optimistic Detailed state, toggle Stuck sessions off before the detail PUT resolves, then
  //    reject the detail PUT with 403. Written detail rolls back to Concise with the error alert
  //    while the overlapping category change persists in both dashboard and daemon config.
  await page.goto(`${daemon.baseURL}/#/settings/inbox`);
  const summary = page.getByRole("region", { name: "Effective Inbox rules" });
  const stuckToggle = page.getByRole("checkbox", { name: "Stuck sessions" });
  await expect(page.getByRole("radio", { name: "Concise" })).toBeChecked();
  await expect(stuckToggle).toBeChecked();
  await expect(summary).toContainText("Concise previews in Inbox now");

  let putReceived!: () => void;
  const waitPut = new Promise<void>((resolve) => { putReceived = resolve; });
  let releaseReject!: () => void;
  const holdReject = new Promise<void>((resolve) => { releaseReject = resolve; });
  let releaseCatSuccess!: () => void;
  const holdCatSuccess = new Promise<void>((resolve) => { releaseCatSuccess = resolve; });

  await page.route("**/api/ui/config", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { inbox?: { writtenDetail?: string; categories?: { stuck?: boolean } } } | null;
      if (body?.inbox?.writtenDetail !== undefined) {
        putReceived();
        await holdReject;
        await route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ error: "Only the operator can change Inbox written detail" }),
        });
        return;
      }
      if (body?.inbox?.categories?.stuck !== undefined) {
        await holdCatSuccess;
        await route.continue();
        return;
      }
    }
    await route.continue();
  });
  await page.getByRole("radio", { name: "Detailed" }).click();
  await waitPut;
  await expect(page.getByRole("radio", { name: "Detailed" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "Concise" })).not.toBeChecked();
  await expect(summary).toContainText("Detailed previews in Inbox now");

  // Apply an overlapping category save while the Written detail PUT is still pending.
  await stuckToggle.uncheck();
  await expect(stuckToggle).not.toBeChecked();

  releaseReject();
  await expect(page.getByRole("alert")).toContainText("Could not save Inbox written detail. Reverted to the active value.");
  await expect(page.getByRole("radio", { name: "Concise" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "Detailed" })).not.toBeChecked();
  await expect(summary).toContainText("Concise previews in Inbox now");
  await expect(stuckToggle).not.toBeChecked();
  releaseCatSuccess();
  await expect.poll(async () => {
    const { config } = await api<{ config: { inbox: { writtenDetail: string; categories: { stuck: boolean } } } }>(
      daemon,
      "/api/ui/config",
    );
    return { writtenDetail: config.inbox.writtenDetail, stuck: config.inbox.categories.stuck };
  }).toEqual({ writtenDetail: "concise", stuck: false });
  await page.unroute("**/api/ui/config");

  // 1b. Reverse overlap: hold and reject a category PUT (stuck: true) while allowing an overlapping
  //     Written detail save (Detailed) to succeed. Stuck sessions reverts to unchecked while Detailed
  //     stays active in both the dashboard and daemon configuration.
  let catPutReceived!: () => void;
  const waitCatPut = new Promise<void>((resolve) => { catPutReceived = resolve; });
  let releaseCatReject!: () => void;
  const holdCatReject = new Promise<void>((resolve) => { releaseCatReject = resolve; });
  let releaseDetailSuccess!: () => void;
  const holdDetailSuccess = new Promise<void>((resolve) => { releaseDetailSuccess = resolve; });

  await page.route("**/api/ui/config", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { inbox?: { writtenDetail?: string; categories?: { stuck?: boolean } } } | null;
      if (body?.inbox?.categories?.stuck !== undefined) {
        catPutReceived();
        await holdCatReject;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Simulated category save failure" }),
        });
        return;
      }
      if (body?.inbox?.writtenDetail !== undefined) {
        await holdDetailSuccess;
        await route.continue();
        return;
      }
    }
    await route.continue();
  });

  await stuckToggle.check();
  await waitCatPut;
  await expect(stuckToggle).toBeChecked();

  await page.getByRole("radio", { name: "Detailed" }).click();
  await expect(page.getByRole("radio", { name: "Detailed" })).toBeChecked();

  releaseCatReject();
  await expect(stuckToggle).not.toBeChecked();
  await expect(page.getByRole("alert")).toContainText("Could not save Stuck sessions visibility. Reverted to the active value.");
  await expect(page.getByRole("radio", { name: "Detailed" })).toBeChecked();
  await expect(summary).toContainText("Detailed previews in Inbox now");
  releaseDetailSuccess();
  await expect.poll(async () => {
    const { config } = await api<{ config: { inbox: { writtenDetail: string; categories: { stuck: boolean } } } }>(
      daemon,
      "/api/ui/config",
    );
    return { writtenDetail: config.inbox.writtenDetail, stuck: config.inbox.categories.stuck };
  }).toEqual({ writtenDetail: "detailed", stuck: false });
  await page.unroute("**/api/ui/config");

  // Successful retry clears the category save error beside Stuck sessions and persists in daemon.
  await stuckToggle.check();
  await expect(stuckToggle).toBeChecked();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect.poll(async () =>
    (await api<{ config: { inbox: { categories: { stuck: boolean } } } }>(daemon, "/api/ui/config")).config.inbox.categories.stuck,
  ).toBe(true);
  await stuckToggle.uncheck();
  await expect(stuckToggle).not.toBeChecked();
  await expect.poll(async () =>
    (await api<{ config: { inbox: { categories: { stuck: boolean } } } }>(daemon, "/api/ui/config")).config.inbox.categories.stuck,
  ).toBe(false);

  // Rejected Reports visibility save shows an alert beside Reports, reverts to checked, and clears on retry.
  const reportsToggle = page.getByRole("checkbox", { name: "Reports" });
  await expect(reportsToggle).toBeChecked();
  await page.route("**/api/ui/config", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { inbox?: { categories?: { reports?: boolean } } } | null;
      if (body?.inbox?.categories?.reports !== undefined) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Simulated reports visibility failure" }),
        });
        return;
      }
    }
    await route.continue();
  });
  await reportsToggle.click();
  await expect(reportsToggle).toBeChecked();
  await expect(page.getByRole("alert")).toContainText("Could not save Reports visibility. Reverted to the active value.");
  await page.unroute("**/api/ui/config");
  await reportsToggle.uncheck();
  await expect(reportsToggle).not.toBeChecked();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect.poll(async () =>
    (await api<{ config: { inbox: { categories: { reports: boolean } } } }>(daemon, "/api/ui/config")).config.inbox.categories.reports,
  ).toBe(false);
  await reportsToggle.check();
  await expect(reportsToggle).toBeChecked();
  await expect.poll(async () =>
    (await api<{ config: { inbox: { categories: { reports: boolean } } } }>(daemon, "/api/ui/config")).config.inbox.categories.reports,
  ).toBe(true);

  // 1c. Stale same-field rejection: start on Concise, hold the first Detailed PUT (gen 1),
  //     switch to Concise (gen 2) and back to Detailed (gen 3), then reject the held gen-1 Detailed
  //     PUT while holding gen-2 Concise. Because gen 1 and gen 3 share the same value ("detailed"),
  //     only the generation check keeps Detailed active across the stale rejection; after gen 2 and
  //     gen 3 commit, both dashboard and daemon remain on Detailed with no stale error.
  await page.getByRole("radio", { name: "Concise" }).click();
  await expect(page.getByRole("radio", { name: "Concise" })).toBeChecked();
  await expect.poll(async () =>
    (await api<{ config: { inbox: { writtenDetail: string } } }>(daemon, "/api/ui/config")).config.inbox.writtenDetail,
  ).toBe("concise");

  let detailPutCount = 0;
  let firstDetailedArrived!: () => void;
  const waitFirstDetailed = new Promise<void>((resolve) => { firstDetailedArrived = resolve; });
  let releaseFirstDetailedReject!: () => void;
  const holdFirstDetailed = new Promise<void>((resolve) => { releaseFirstDetailedReject = resolve; });
  let concisePutArrived!: () => void;
  const waitConcisePut = new Promise<void>((resolve) => { concisePutArrived = resolve; });
  let releaseConcisePut!: () => void;
  const holdConcisePut = new Promise<void>((resolve) => { releaseConcisePut = resolve; });
  let secondDetailedCommitted!: () => void;
  const waitSecondDetailed = new Promise<void>((resolve) => { secondDetailedCommitted = resolve; });

  await page.route("**/api/ui/config", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { inbox?: { writtenDetail?: string } } | null;
      const val = body?.inbox?.writtenDetail;
      if (val !== undefined) {
        detailPutCount += 1;
        if (detailPutCount === 1 && val === "detailed") {
          firstDetailedArrived();
          await holdFirstDetailed;
          await route.fulfill({
            status: 403,
            contentType: "application/json",
            body: JSON.stringify({ error: "Stale write rejected" }),
          });
          return;
        }
        if (detailPutCount === 2 && val === "concise") {
          concisePutArrived();
          await holdConcisePut;
          await route.continue();
          return;
        }
        if (detailPutCount === 3 && val === "detailed") {
          await route.continue();
          secondDetailedCommitted();
          return;
        }
      }
    }
    await route.continue();
  });

  await page.getByRole("radio", { name: "Detailed" }).click();
  await waitFirstDetailed;
  await page.getByRole("radio", { name: "Concise" }).click();
  await page.getByRole("radio", { name: "Detailed" }).click();

  // Reject the stale first Detailed write and wait for the queued Concise write to start:
  // the stale rollback handler has now completed, and only the generation check keeps Detailed active.
  releaseFirstDetailedReject();
  await waitConcisePut;
  await expect(page.getByRole("radio", { name: "Detailed" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "Concise" })).not.toBeChecked();
  await expect(summary).toContainText("Detailed previews in Inbox now");
  await expect(page.getByRole("alert")).toHaveCount(0);

  // Release the queued Concise write so the newer Detailed write commits to the daemon.
  releaseConcisePut();
  await waitSecondDetailed;
  await expect(page.getByRole("radio", { name: "Detailed" })).toBeChecked();
  await expect(summary).toContainText("Detailed previews in Inbox now");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect.poll(async () =>
    (await api<{ config: { inbox: { writtenDetail: string } } }>(daemon, "/api/ui/config")).config.inbox.writtenDetail,
  ).toBe("detailed");
  await page.unroute("**/api/ui/config");

  // 1d. Double-failure rollback to the last daemon-confirmed value (never an unconfirmed optimistic value):
  //     Start on confirmed Concise + Stuck sessions unchecked. Click Detailed then Concise before the
  //     first save fails and fail both (403); dashboard must remain on confirmed Concise, not Detailed.
  //     Then toggle Stuck sessions on -> off and fail both (500); checkbox must remain unchecked.
  await page.getByRole("radio", { name: "Concise" }).click();
  await expect(page.getByRole("radio", { name: "Concise" })).toBeChecked();
  await expect.poll(async () =>
    (await api<{ config: { inbox: { writtenDetail: string } } }>(daemon, "/api/ui/config")).config.inbox.writtenDetail,
  ).toBe("concise");

  let doubleFailDetailCount = 0;
  let firstDoubleFailArrived!: () => void;
  const waitFirstDoubleFail = new Promise<void>((resolve) => { firstDoubleFailArrived = resolve; });
  let releaseDoubleFail!: () => void;
  const holdDoubleFail = new Promise<void>((resolve) => { releaseDoubleFail = resolve; });
  let secondDoubleFailDone!: () => void;
  const waitSecondDoubleFail = new Promise<void>((resolve) => { secondDoubleFailDone = resolve; });

  await page.route("**/api/ui/config", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { inbox?: { writtenDetail?: string } } | null;
      if (body?.inbox?.writtenDetail !== undefined) {
        doubleFailDetailCount += 1;
        if (doubleFailDetailCount === 1) {
          firstDoubleFailArrived();
          await holdDoubleFail;
        }
        await route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ error: "Both detail saves rejected" }),
        });
        if (doubleFailDetailCount === 2) secondDoubleFailDone();
        return;
      }
    }
    await route.continue();
  });

  await page.getByRole("radio", { name: "Detailed" }).click();
  await waitFirstDoubleFail;
  await page.getByRole("radio", { name: "Concise" }).click();
  releaseDoubleFail();
  await waitSecondDoubleFail;
  await expect(page.getByRole("alert")).toContainText("Could not save Inbox written detail. Reverted to the active value.");
  await expect(page.getByRole("radio", { name: "Concise" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "Detailed" })).not.toBeChecked();
  await expect(summary).toContainText("Concise previews in Inbox now");
  await page.unroute("**/api/ui/config");

  let doubleFailCatCount = 0;
  let firstCatDoubleFailArrived!: () => void;
  const waitFirstCatDoubleFail = new Promise<void>((resolve) => { firstCatDoubleFailArrived = resolve; });
  let releaseCatDoubleFail!: () => void;
  const holdCatDoubleFail = new Promise<void>((resolve) => { releaseCatDoubleFail = resolve; });
  let secondCatDoubleFailDone!: () => void;
  const waitSecondCatDoubleFail = new Promise<void>((resolve) => { secondCatDoubleFailDone = resolve; });

  await page.route("**/api/ui/config", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { inbox?: { categories?: { stuck?: boolean } } } | null;
      if (body?.inbox?.categories?.stuck !== undefined) {
        doubleFailCatCount += 1;
        if (doubleFailCatCount === 1) {
          firstCatDoubleFailArrived();
          await holdCatDoubleFail;
        }
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Both category saves rejected" }),
        });
        if (doubleFailCatCount === 2) secondCatDoubleFailDone();
        return;
      }
    }
    await route.continue();
  });

  await stuckToggle.check();
  await waitFirstCatDoubleFail;
  await stuckToggle.uncheck();
  releaseCatDoubleFail();
  await waitSecondCatDoubleFail;
  await expect(stuckToggle).not.toBeChecked();
  await expect(page.getByRole("alert").last()).toContainText("Could not save Stuck sessions visibility. Reverted to the active value.");
  await page.unroute("**/api/ui/config");

  // 2. Real backup snapshot containing Detailed + nondefault category (Stuck sessions off).
  await api(daemon, "/api/ui/config", { inbox: { writtenDetail: "detailed", categories: { stuck: false } } }, "PUT");
  await daemon.crash();
  const backupsDir = join(daemon.home, "backups", "settings");
  for (const file of readdirSync(backupsDir).filter((name) => name.endsWith(".json"))) {
    unlinkSync(join(backupsDir, file));
  }
  await daemon.restart();

  let snapshot: { id: string; digest: string } | undefined;
  await expect.poll(async () => {
    const res = await fetch(`${daemon.baseURL}/api/settings-backups`);
    const body = await res.json() as { snapshots: Array<{ id: string; status: string; digest?: string }> };
    const ready = body.snapshots.find((item) => item.status === "ready" && item.digest);
    snapshot = ready ? { id: ready.id, digest: ready.digest! } : undefined;
    return snapshot !== undefined;
  }, { timeout: 30_000 }).toBe(true);

  // Change both values away from the snapshot, then open Settings > Inbox and verify the changed state.
  await api(daemon, "/api/ui/config", { inbox: { writtenDetail: "concise", categories: { stuck: true } } }, "PUT");
  await page.goto(`${daemon.baseURL}/#/settings/inbox`);
  await expect(page.getByRole("radio", { name: "Concise" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Stuck sessions" })).toBeChecked();
  expect((await mcpGuidance(daemon)).style ?? "").toContain("two short sentences");

  // Restore the snapshot while the dashboard remains open (no reload); SSE settings_restored reconciles both UI and guidance.
  const restored = await fetch(`${daemon.baseURL}/api/settings-backups/${snapshot!.id}/restore`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      expectedDigest: snapshot!.digest,
      requestId: randomUUID(),
      confirmation: SETTINGS_RESTORE_CONFIRMATION,
    }),
  });
  expect(restored.status, await restored.clone().text()).toBe(200);

  await expect(page.getByRole("radio", { name: "Detailed" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Stuck sessions" })).not.toBeChecked();
  await expect(page.getByRole("region", { name: "Effective Inbox rules" })).toContainText("Detailed previews in Inbox now");
  await expect.poll(async () => (await mcpGuidance(daemon)).style ?? "").toContain("five sentences");

  // 3. Indented Markdown code block and one-column GFM table with short prose stay behind Show full text until disclosed.
  const indentedSession = await startSession(daemon, "Indented Check");
  await postReport(
    daemon,
    indentedSession.cwd,
    "Indented snippet ready",
    "Short intro sentence.\n\n    const indentedBrowserSentinel = 99;",
  );
  await postReport(
    daemon,
    indentedSession.cwd,
    "One-column table ready",
    "Build passed.\n\n| Check |\n| --- |\n| oneColumnReadySentinel |",
  );
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: /Inbox,.*2 items to read/ }).click();
  const formattedInbox = page.getByRole("dialog", { name: "Attention inbox" });

  await formattedInbox.getByRole("option", { name: /Indented snippet ready/ }).click();
  const indentedArticle = formattedInbox.getByRole("article", { name: /Report: Indented snippet ready/ });
  await expect(indentedArticle).toContainText("Short intro sentence.");
  await expect(indentedArticle).not.toContainText("indentedBrowserSentinel");
  const indentedToggle = indentedArticle.getByRole("button", { name: "Show full text" });
  await indentedToggle.focus();
  await page.keyboard.press("Enter");
  await expect(indentedArticle).toContainText("indentedBrowserSentinel");
  await page.keyboard.press("Enter");
  await expect(indentedArticle).not.toContainText("indentedBrowserSentinel");

  await formattedInbox.getByRole("option", { name: /One-column table ready/ }).click();
  const tableArticle = formattedInbox.getByRole("article", { name: /Report: One-column table ready/ });
  await expect(tableArticle).toContainText("Build passed.");
  await expect(tableArticle).not.toContainText("oneColumnReadySentinel");
  const tableToggle = tableArticle.getByRole("button", { name: "Show full text" });
  await tableToggle.focus();
  await page.keyboard.press("Enter");
  await expect(tableArticle).toContainText("oneColumnReadySentinel");
  await page.keyboard.press("Enter");
  await expect(tableArticle).not.toContainText("oneColumnReadySentinel");

  // 4. Failure-plus-warning fixture at normal 1280x800 split width keeps the production failure
  //    visibly readable inside the rendered Inbox row itself (not hidden behind single-line ellipsis).
  await api(daemon, "/api/ui/config", { inbox: { writtenDetail: "concise" } }, "PUT");
  await postReport(
    daemon,
    indentedSession.cwd,
    "Nightly promotion audit",
    "Completed the nightly verification sweep across staging clusters. Production promotion failed. Warning: manual log archival is scheduled after the weekend maintenance window finishes.",
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  const failureRow = formattedInbox.getByRole("option", { name: /Nightly promotion audit/ });
  await expect(failureRow).toBeVisible();
  await expect(failureRow).toContainText("Production promotion failed.");
  const previewFitsRow = await failureRow.locator(".inbox-split-row-preview").evaluate((el) => ({
    text: el.textContent ?? "",
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
  expect(previewFitsRow.text).toContain("Production promotion failed.");
  expect(previewFitsRow.scrollHeight).toBeLessThanOrEqual(previewFitsRow.clientHeight + 2);
  await failureRow.click();
  await capture(formattedInbox, "inbox-row-failure-readable", page);

  // 5. Positive-lead deployment qualification fixture: Concise mode keeps the omitted negation
  //    ("No production changes were applied.") visibly readable in both the Inbox row and the
  //    collapsed Caveats section before the operator expands the Report.
  await postReport(
    daemon,
    indentedSession.cwd,
    "Deployment dry run",
    "The deployment succeeded. The checks passed. No production changes were applied.",
  );
  const qualificationRow = formattedInbox.getByRole("option", { name: /Deployment dry run/ });
  await expect(qualificationRow).toBeVisible();
  await expect(qualificationRow).toContainText("No production changes were applied.");
  const qualRowFit = await qualificationRow.locator(".inbox-split-row-preview").evaluate((el) => ({
    text: el.textContent ?? "",
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
  expect(qualRowFit.text).toContain("No production changes were applied.");
  expect(qualRowFit.scrollHeight).toBeLessThanOrEqual(qualRowFit.clientHeight + 2);
  await qualificationRow.click();
  const qualificationArticle = formattedInbox.getByRole("article", { name: /Report: Deployment dry run/ });
  await expect(qualificationArticle).toContainText("The deployment succeeded. The checks passed.");
  await expect(qualificationArticle.getByRole("region", { name: "Exceptions and caveats" })).toContainText(
    "No production changes were applied.",
  );
  await expect(qualificationArticle).toContainText("Concise preview · 2 of 3 sentences");
  await expect(qualificationArticle.getByRole("button", { name: "Show full text" })).toBeVisible();
  await capture(formattedInbox, "inbox-deployment-qualification-preview", page);
});

voiceRepliesTest("Focused Inbox Phase 1: Replies visibility toggle and filing/scope selectors from Settings > Inbox control unread Replies and sync with Voice settings", async ({ dashboard: page, daemon }) => {
  voiceRepliesTest.setTimeout(240_000);
  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "report-briefs", false);
  await setFlag(daemon, "reply-briefs", false);
  await setFlag(daemon, "inbox-settings-hub", false);
  await enableVoiceReplies(daemon);
  await setFlag(daemon, "voice-answer-length", true);
  const speaker = await beSpeaker(daemon);
  const peer = await page.context().newPage();
  try {
    const { session, identity } = await prepareVoiceReplySession(page, daemon);
    const readDeliveredPrompt = (requestId: string): string | null => {
      if (!session.transcriptPath) return null;
      const lines = readFileSync(session.transcriptPath, "utf8").trim().split("\n");
      for (const line of lines) {
        const rec = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
        if (rec.type !== "user") continue;
        const content = typeof rec.message?.content === "string"
          ? rec.message.content
          : Array.isArray(rec.message?.content)
            ? (rec.message.content as Array<{ type?: string; text?: string }>)
                .filter((b) => b.type === "text" && typeof b.text === "string")
                .map((b) => b.text)
                .join("\n")
            : "";
        if (content.includes(requestId)) return content.replaceAll(requestId, "<request-id>");
      }
      return null;
    };

    // Change When to file and Which requests from Settings > Inbox and verify both distinct saved values.
    await page.goto(`${daemon.baseURL}/#/settings/inbox`);
    await page.getByLabel("When to file").selectOption("always");
    await page.getByLabel("Which requests").selectOption("voice-and-cued");

    await expect.poll(async () => {
      const { config } = await api<{ config: { spokenReplies: { replyFiling: string; replyScope: string } } }>(
        daemon,
        "/api/voice/config",
      );
      return { replyFiling: config.spokenReplies.replyFiling, replyScope: config.spokenReplies.replyScope };
    }).toEqual({ replyFiling: "always", replyScope: "voice-and-cued" });

    // A rejected Reply preference save in Settings > Inbox surfaces the daemon error beside the
    // Reply controls, reverts the selector to its confirmed value, and clears on the next save.
    await page.route("**/api/voice/config", async (route) => {
      if (route.request().method() === "PUT") {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Reply filing save rejected by daemon" }),
        });
        return;
      }
      await route.continue();
    });
    await page.getByLabel("When to file").selectOption("unspoken");
    await expect(page.getByRole("alert")).toContainText("Reply filing save rejected by daemon");
    await expect(page.getByLabel("When to file")).toHaveValue("always");
    await page.unroute("**/api/voice/config");
    await page.getByLabel("When to file").selectOption("unspoken");
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect.poll(async () =>
      (await api<{ config: { spokenReplies: { replyFiling: string } } }>(daemon, "/api/voice/config")).config.spokenReplies.replyFiling,
    ).toBe("unspoken");
    await page.getByLabel("When to file").selectOption("always");
    await expect(page.getByLabel("When to file")).toHaveValue("always");
    await expect.poll(async () =>
      (await api<{ config: { spokenReplies: { replyFiling: string } } }>(daemon, "/api/voice/config")).config.spokenReplies.replyFiling,
    ).toBe("always");

    // Ordinary conversation independence: switch Written detail between Concise and Detailed while
    // sending the exact same direct-answer request to the real Claude adapter. Report guidance
    // changes, while the marked prompt and spokenAnswer length instructions sent to the ordinary
    // conversation adapter stay byte-for-byte identical.
    await api(daemon, "/api/voice/config", { spokenReplies: { directAnswers: true, answerLength: "detailed" } }, "PUT");
    const ordinaryQuestion = "Did the probe pass? This is the spoken adapter probe. Answer aloud.";
    expect((await mcpGuidance(daemon)).style ?? "").toContain("two short sentences");
    const conciseOrdId = await sendVoiceReplyRequest(daemon, session, ordinaryQuestion);
    await expect.poll(() => confirmed(daemon, conciseOrdId), { timeout: 30_000 }).toBeTruthy();
    const conciseDeliveredPrompt = readDeliveredPrompt(conciseOrdId);
    expect(conciseDeliveredPrompt).toContain("Also give a spokenAnswer");

    await page.getByRole("radio", { name: "Detailed" }).click();
    await expect.poll(async () => (await mcpGuidance(daemon)).style ?? "").toContain("five sentences");
    const detailedOrdId = await sendVoiceReplyRequest(daemon, session, ordinaryQuestion);
    await expect.poll(() => confirmed(daemon, detailedOrdId), { timeout: 30_000 }).toBeTruthy();
    const detailedDeliveredPrompt = readDeliveredPrompt(detailedOrdId);
    expect(detailedDeliveredPrompt).toBe(conciseDeliveredPrompt);

    // Return to Concise and turn directAnswers off before filing a single multi-sentence work Reply.
    await page.getByRole("radio", { name: "Concise" }).click();
    await expect.poll(async () => (await mcpGuidance(daemon)).style ?? "").toContain("two short sentences");
    await api(daemon, "/api/voice/config", { spokenReplies: { directAnswers: false } }, "PUT");
    // Mark any Replies filed by the ordinary direct-answer turns read so the multi-sentence Reply stands alone.
    const existingReplies = await api<{ replies: Array<{ id: string }> }>(daemon, "/api/voice/replies");
    for (const r of existingReplies.replies) {
      await api(daemon, `/api/voice/replies/${encodeURIComponent(r.id)}/read`, {}, "POST");
    }

    // Voice settings reflects both distinct selector changes made in Settings > Inbox.
    await openSpokenRepliesSection(peer, "Inbox replies", daemon.baseURL);
    const voiceRepliesTab = peer.getByRole("tabpanel", { name: "Inbox replies" });
    await expect(voiceRepliesTab.getByLabel("When to file")).toHaveValue("always");
    await expect(voiceRepliesTab.getByLabel("Which requests")).toHaveValue("voice-and-cued");

    // File one multi-sentence unread Reply and verify Written detail (Concise vs Detailed) updates
    // which sentences the Reply card displays live, plus hiding/showing Replies removes and restores it.
    const requestId = await sendVoiceReplyRequest(
      daemon,
      session,
      "Fix CI for the spoken adapter probe. Include full verification notes.",
    );
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 }).toEqual({
      voice: identity.voiceId,
      text: "My reply is in your inbox.",
    });
    await expect.poll(() => replyState(daemon, requestId), { timeout: 15_000 }).toBe("filed");

    await peer.setViewportSize({ width: 1280, height: 800 });
    await peer.goto(`${daemon.baseURL}/#/fleet`);
    await expect(peer.getByRole("button", { name: "Inbox, 0 to answer, 1 item to read" })).toBeVisible();
    await peer.getByRole("button", { name: "Inbox, 0 to answer, 1 item to read" }).click();
    const openInbox = peer.getByRole("dialog", { name: "Attention inbox" });
    await expect(repliesGroup(openInbox).getByRole("option")).toHaveCount(1);
    await expect(repliesGroup(openInbox).getByRole("option")).toContainText("The probe passed.");
    await repliesGroup(openInbox).getByRole("option").click();

    const replyCard = openInbox.getByRole("article", { name: "Reply: The probe passed." });
    await expect(replyCard).toContainText("The probe passed. Every unit check finished cleanly.");
    await expect(replyCard).not.toContainText("Staging smoke verification ran across all shards.");
    await expect(replyCard).toContainText("nightly archival still needs manual review.");
    await expect(replyCard).toContainText("Concise preview · 2 of 4 sentences");
    await expect(replyCard.getByRole("button", { name: "Show full text" })).toBeVisible();
    await capture(openInbox, "reply-concise-preview", peer);

    // Switch Written detail to Detailed in Settings > Inbox: the selected Reply updates live to show
    // all 4 sentences without needing Show full text.
    await page.getByRole("radio", { name: "Detailed" }).click();
    await expect(replyCard).toContainText("Staging smoke verification ran across all shards.");
    await expect(replyCard).toContainText("nightly archival still needs manual review.");
    await expect(replyCard.getByRole("button", { name: "Show full text" })).toHaveCount(0);

    // Switch back to Concise: the Reply returns to the 2-sentence Concise preview live.
    await page.getByRole("radio", { name: "Concise" }).click();
    await expect(replyCard).not.toContainText("Staging smoke verification ran across all shards.");
    await expect(replyCard).toContainText("Concise preview · 2 of 4 sentences");
    await openInbox.getByRole("button", { name: /Close/ }).click();

    // Hide Replies from Settings > Inbox: row and unread count disappear without marking read.
    await page.getByRole("checkbox", { name: "Replies" }).uncheck();
    await expect(page.getByRole("region", { name: "Effective Inbox rules" })).toContainText(
      "(hidden in Inbox while filing continues)",
    );
    await expect(peer.getByRole("button", { name: "Inbox, 0 to answer" })).toBeVisible();
    await peer.getByRole("button", { name: "Inbox, 0 to answer" }).click();
    const hiddenRepliesInbox = peer.getByRole("dialog", { name: "Attention inbox" });
    await expect(repliesGroup(hiddenRepliesInbox)).toHaveCount(0);
    await expect(hiddenRepliesInbox.getByRole("option", { name: /The probe passed\./ })).toHaveCount(0);
    await hiddenRepliesInbox.getByRole("button", { name: /Close/ }).click();

    // Show Replies again: the same unread Reply row and unread count return.
    await page.getByRole("checkbox", { name: "Replies" }).check();
    await expect(peer.getByRole("button", { name: "Inbox, 0 to answer, 1 item to read" })).toBeVisible();
    await peer.getByRole("button", { name: "Inbox, 0 to answer, 1 item to read" }).click();
    const restoredRepliesInbox = peer.getByRole("dialog", { name: "Attention inbox" });
    await expect(repliesGroup(restoredRepliesInbox).getByRole("option")).toHaveCount(1);
    await expect(repliesGroup(restoredRepliesInbox).getByRole("option")).toContainText("The probe passed.");
    await repliesGroup(restoredRepliesInbox).getByRole("option").click();
    await expect(restoredRepliesInbox.getByRole("article", { name: "Reply: The probe passed." }).getByRole("button", { name: "Mark read" })).toBeVisible();
    await restoredRepliesInbox.getByRole("button", { name: /Close/ }).click();
  } finally {
    await peer.close();
    await speaker.exit();
  }
});
