import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect } from "../fixtures/test.ts";
import { api, capture, enable, prepare, repliesGroup, replyState, send, setFlag, test as baseVoiceRepliesTest } from "../fixtures/voice-replies.ts";
import { beSpeaker } from "../fixtures/voice.ts";

const test = baseVoiceRepliesTest.extend({
  daemonEnv: async ({ daemonEnv }, provide, testInfo) => {
    const summaryLog = join(testInfo.outputDir, "inbox-summary-calls.jsonl");
    await provide({
      ...daemonEnv,
      MISSION_INBOX_SUMMARY_QUIET_MS: "400",
      MISSION_INBOX_SUMMARY_RATE_LIMIT_MS: "500",
      MC_FAKE_INBOX_SUMMARY_LOG: summaryLog,
    });
  },
});

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const entry = page.getByRole("button", { name: /^Inbox\b/ })
    .or(page.locator("button.pulse-seg").filter({ hasText: /to answer|to read|snoozed/ }))
    .first();
  await expect(async () => {
    if (!(await inbox.isVisible())) await entry.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

async function sendSpokenReply(
  daemon: Parameters<typeof send>[0],
  session: Parameters<typeof send>[1],
  writtenAnswer: string,
  takeaway = "Short spoken line.",
): Promise<string> {
  const payload = JSON.stringify({ takeaway, covers: false, writtenAnswer });
  const reqId = await send(daemon, session, `E2E_SPOKEN_REPLY:${payload}`);
  await expect.poll(() => replyState(daemon, reqId), { timeout: 30_000 }).toBe("filed");
  return reqId;
}

// Fixture markers (`FIXTURE_1_HALLUCINATE`, `FIXTURE_2_OMIT_CORRECTION`) instruct
// `fake-claude.mjs` to return deterministic invalid candidates so the browser spec
// exercises live extractive rejection alongside the valid positive control without
// spending model tokens.
test("automatic summaries: Settings controls, Fixture 1 & 2 rejection across two windows and reconnect, positive AI summary, and immediate opt-out", async ({ dashboard: page, daemon }, testInfo) => {
  test.setTimeout(240_000);
  const summaryLogPath = join(testInfo.outputDir, "inbox-summary-calls.jsonl");

  await enable(daemon);
  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "reply-briefs", false);
  await setFlag(daemon, "inbox-settings-hub", false);
  await api(daemon, "/api/voice/config", { spokenReplies: { replyFiling: "always", replyScope: "all" } }, "PUT");
  const speaker = await beSpeaker(daemon);

  try {
    await page.goto(`${daemon.baseURL}/#/settings/inbox`);
    const autoSwitch = page.getByRole("checkbox", { name: "Automatic Inbox summaries" });
    await expect(autoSwitch).toBeVisible();
    await expect(autoSwitch).toBeChecked();
    await expect(page.getByRole("region", { name: "Effective Inbox rules" })).toContainText("Automatic summaries:");
    const autoSection = page.locator('[data-anchor="inbox/automatic-summaries"]');
    await autoSection.scrollIntoViewIfNeeded();
    await capture("focused-inbox-phase5", autoSection, "01-inbox-settings-automatic");

    await page.goto(`${daemon.baseURL}/#/settings/models`);
    const inboxSummaryLabel = page.getByText("Inbox summaries");
    await expect(inboxSummaryLabel).toBeVisible();
    await expect(page.getByText("Original provider (verified)")).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Inbox summaries provider" })).toHaveCount(0);
    const inboxSummaryRow = page.locator("tr, .settings-matrix-row, .llm-job-row").filter({ hasText: "Inbox summaries" }).first();
    await inboxSummaryRow.scrollIntoViewIfNeeded();
    await capture("focused-inbox-phase5", inboxSummaryRow, "05-models-settings-inbox-summary");

    const { session } = await prepare(page, daemon);
    const peer = await page.context().newPage();

    // Fixture 1: fake Claude returns "CI passed." citing Reply 1 para 1.
    await sendSpokenReply(daemon, session, "CI is still running. FIXTURE_1_HALLUCINATE");
    await sendSpokenReply(daemon, session, "Review requested.");

    await expect.poll(() => {
      try {
        return readFileSync(summaryLogPath, "utf8").trim().split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    }, { timeout: 20_000 }).toBeGreaterThanOrEqual(1);

    await page.goto(`${daemon.baseURL}/#/fleet`);
    await peer.goto(`${daemon.baseURL}/#/fleet`);
    const inbox1 = await openInbox(page);
    const inbox2 = await openInbox(peer);
    await expectContentClearsBorder(inbox1);

    await repliesGroup(inbox1).getByRole("option").first().click();
    await repliesGroup(inbox2).getByRole("option").first().click();

    const card1 = inbox1.getByRole("article", { name: /Replies from .*: 2 unread replies/ });
    const card2 = inbox2.getByRole("article", { name: /Replies from .*: 2 unread replies/ });
    await expect(card1).toContainText("Local preview");
    await expect(card1).not.toContainText("AI summary ·");
    await expect(card1).not.toContainText("CI passed.");
    await expect(card2).toContainText("Local preview");
    await expect(card2).not.toContainText("CI passed.");
    await card1.getByText("Why local preview?").click();
    await expect(card1).toContainText("verbatim source checks");

    await peer.reload();
    const inbox2Reconnected = await openInbox(peer);
    await repliesGroup(inbox2Reconnected).getByRole("option").first().click();
    const card2Reconnected = inbox2Reconnected.getByRole("article", { name: /Replies from .*: 2 unread replies/ });
    await expect(card2Reconnected).toContainText("Local preview");
    await expect(card2Reconnected).not.toContainText("CI passed.");

    await card1.getByRole("button", { name: "Mark 2 read" }).click();
    await expect(card1).toHaveCount(0);

    // Fixture 2: fake Claude omits Reply 3, which corrects Reply 1.
    await sendSpokenReply(daemon, session, "CI passed. FIXTURE_2_OMIT_CORRECTION");
    await sendSpokenReply(daemon, session, "Review requested.");
    await sendSpokenReply(daemon, session, "Correction. CI failed on the release branch.");

    await expect.poll(() => {
      try {
        return readFileSync(summaryLogPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .some((line) => (JSON.parse(line) as { prompt?: string }).prompt?.includes("Correction. CI failed on the release branch."));
      } catch {
        return false;
      }
    }, { timeout: 20_000 }).toBe(true);

    await repliesGroup(inbox1).getByRole("option").first().click();
    const f2Card1 = inbox1.getByRole("article", { name: /Replies from .*: 3 unread replies/ });
    await f2Card1.getByText("Why local preview?").click();
    await expect(f2Card1).toContainText("verbatim source checks", { timeout: 20_000 });
    await expect(f2Card1).toContainText("Local preview");
    await expect(f2Card1).toContainText("Correction. CI failed on the release branch.");
    await expect(f2Card1.getByRole("region", { name: "Earlier updates" })).toContainText("CI passed.");
    await capture("focused-inbox-phase5", inbox1, "02-rejected-correction-local-preview");

    await peer.reload();
    const inbox2F2 = await openInbox(peer);
    await repliesGroup(inbox2F2).getByRole("option").first().click();
    const f2Card2 = inbox2F2.getByRole("article", { name: /Replies from .*: 3 unread replies/ });
    await expect(f2Card2).toContainText("Local preview");
    await expect(f2Card2).toContainText("Correction. CI failed on the release branch.");

    await f2Card1.getByRole("button", { name: "Mark 3 read" }).click();
    await expect(f2Card1).toHaveCount(0);

    // Positive control: two identical consecutive progress updates plus a distinct compatible update.
    await sendSpokenReply(daemon, session, "Build running on shard 1.");
    await sendSpokenReply(daemon, session, "Build running on shard 1.");
    await sendSpokenReply(daemon, session, "Review requested at https://github.com/org/repo/pull/505.");

    await repliesGroup(inbox1).getByRole("option").first().click();
    await repliesGroup(inbox2F2).getByRole("option").first().click();
    const aiCard1 = inbox1.getByRole("article", { name: /Replies from .*: 3 unread replies/ });
    const aiCard2 = inbox2F2.getByRole("article", { name: /Replies from .*: 3 unread replies/ });
    await expect(aiCard1).toContainText("AI summary · Claude Code", { timeout: 20_000 });
    await expect(aiCard2).toContainText("AI summary · Claude Code", { timeout: 20_000 });
    await expect(aiCard1).toContainText("Review requested at https://github.com/org/repo/pull/505.");
    await expect(aiCard1).toContainText("Build running on shard 1.");
    await expect(aiCard1.getByRole("button", { name: "Show 3 originals" })).toBeVisible();
    await capture("focused-inbox-phase5", inbox1, "03-ai-summary-desktop");

    const logLines = readFileSync(summaryLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; prompt: string });
    const lastCall = logLines.at(-1)!;
    expect(lastCall.argv).toContain("--strict-mcp-config");
    expect(lastCall.argv).toContain("--disable-slash-commands");
    expect(lastCall.argv).toContain("--no-chrome");

    const turnOffBtn = aiCard1.getByRole("button", { name: "Turn off automatic summaries" });
    await expect(turnOffBtn).toBeVisible();
    await turnOffBtn.click();
    await expect(aiCard1).toContainText("Local preview", { timeout: 15_000 });
    await expect(aiCard1).not.toContainText("AI summary · Claude Code");
    await expect(aiCard2).toContainText("Local preview", { timeout: 15_000 });
    await expect(aiCard2).not.toContainText("AI summary · Claude Code");

    await peer.setViewportSize({ width: 420, height: 800 });
    const hasOverflow = await inbox2F2.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(hasOverflow).toBe(false);
    await capture("focused-inbox-phase5", inbox2F2, "04-opted-out-narrow");

    await setFlag(daemon, "focused-inbox", false);
    await page.goto(`${daemon.baseURL}/#/settings/inbox`);
    await expect(page.getByRole("checkbox", { name: "Automatic Inbox summaries" })).toHaveCount(0);

    await peer.close();
  } finally {
    await speaker.exit();
  }
});
