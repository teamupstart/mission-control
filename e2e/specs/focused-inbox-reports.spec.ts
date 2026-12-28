import type { Locator, Page } from "@playwright/test";
import { reportPairSnapshotToken } from "../../src/shared/inbox/report-pairs.ts";
import type { ReportItem } from "../../src/shared/reports.ts";
import type { VoiceReplyItem } from "../../src/shared/voice-replies.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect } from "../fixtures/test.ts";
import { api, capture, enable, prepare, repliesGroup, replyState, send, setFlag, test } from "../fixtures/voice-replies.ts";
import { beSpeaker, voiceToken } from "../fixtures/voice.ts";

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

const reportsGroup = (inbox: Locator) => inbox.getByRole("group", { name: "Reports", exact: true });

async function postMcpReport(
  daemonBaseUrl: string,
  token: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return await fetch(`${daemonBaseUrl}/mcp/reports`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token },
    body: JSON.stringify({ env: {}, ...body }),
  });
}

// Focused Inbox Phase 4 (`focused-inbox` + `voice-inbox-replies`):
// Pairs a visible unread Report with its verified matching unread Reply under "Additional details"
// without losing caveats, history, independent actions, drafts across reparenting, or urgent asks.
// Exercises real daemon routes, SSE events, built dashboard, two windows, narrow layout, stale
// replacement refusal, standalone authorized posts, unauthorized refusal, and live rollback.

test("pairs verified Reports and Replies under Additional details, preserves drafts on reparenting, runs transactional joint read across two windows, and rolls back cleanly", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "focused-inbox", true);
  await api(daemon, "/api/voice/config", { spokenReplies: { replyFiling: "always", replyScope: "all" } }, "PUT");

  const speaker = await beSpeaker(daemon);
  try {
    const { session } = await prepare(page, daemon);
    const tok = voiceToken(daemon);

    // 1. Unauthorized caller on /mcp/reports is still refused (401).
    const unauthorized = await postMcpReport(daemon.baseURL, "wrong-token", {
      sessionId: session.id,
      cwd: session.cwd,
      title: "Should fail",
      body: "No valid token.",
    });
    expect(unauthorized.status).toBe(401);

    // 2. File a real Reply via the fake Claude SDK session, add a material caveat to its written
    // text, then post a correlated Report using explicit requestId (late post arrival order).
    const reqCaveat = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, reqCaveat), { timeout: 30_000 }).toBe("filed");

    withDaemonDb(daemon, (db) => {
      db.prepare(`UPDATE voice_replies
        SET written_text = 'Parser audit complete. Zero regressions in unit suite.\n\nCaveat: nightly ARM64 suite is still skipped until runner images refresh.',
            delivery_reason = 'playback-failed'
        WHERE request_id = ?`).run(reqCaveat);
    });
    // Re-publish updated Reply text into the live registry.
    await setFlag(daemon, "focused-inbox", false);
    await setFlag(daemon, "focused-inbox", true);

    const postCaveatReport = await postMcpReport(daemon.baseURL, tok, {
      sessionId: session.id,
      cwd: session.cwd,
      title: "Parser audit report",
      body: "Parser audit complete. Zero regressions in unit suite.",
      url: "https://github.com/org/repo/pull/404",
      requestId: reqCaveat,
    });
    expect(postCaveatReport.ok, await postCaveatReport.clone().text()).toBe(true);
    const { report: caveatReport } = (await postCaveatReport.json()) as { report: ReportItem };
    expect(caveatReport.linkedRequestId).toBe(reqCaveat);

    // 3. File a second real Reply whose written text is an exact repeat of its Report (under `always`).
    const reqRepeat = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, reqRepeat), { timeout: 30_000 }).toBe("filed");
    withDaemonDb(daemon, (db) => {
      db.prepare(`UPDATE voice_replies
        SET written_text = 'Release checklist verified with no exceptions.',
            delivery_reason = 'policy-always'
        WHERE request_id = ?`).run(reqRepeat);
    });
    await setFlag(daemon, "focused-inbox", false);
    await setFlag(daemon, "focused-inbox", true);

    const postRepeatReport = await postMcpReport(daemon.baseURL, tok, {
      sessionId: session.id,
      cwd: session.cwd,
      title: "Release checklist",
      body: "Release checklist verified with no exceptions.",
      requestId: reqRepeat,
    });
    expect(postRepeatReport.ok, await postRepeatReport.clone().text()).toBe(true);
    const { report: repeatReport } = (await postRepeatReport.json()) as { report: ReportItem };
    expect(repeatReport.linkedRequestId).toBe(reqRepeat);

    // 4. Post an authorized standalone Report with NO open matching request: lists cleanly, no Reply fabricated.
    // Settle any unconfirmed initial startup prompt delivery from `runningAgent` so no open request remains.
    withDaemonDb(daemon, (db) => {
      db.prepare("UPDATE operator_request_deliveries SET final_record_id = 'settled-' || request_id WHERE session_id = ? AND final_record_id IS NULL")
        .run(session.id);
    });
    const postStandalone = await postMcpReport(daemon.baseURL, tok, {
      sessionId: session.id,
      cwd: session.cwd,
      title: "Standalone security review",
      body: "No open operator request needed for this review-worthy finding.",
    });
    expect(postStandalone.ok, await postStandalone.clone().text()).toBe(true);
    const { report: standaloneReport } = (await postStandalone.json()) as { report: ReportItem };
    expect(standaloneReport.linkedRequestId).toBeUndefined();

    // 5. Count parity: 2 paired Reports (2) + 1 standalone Report (1) + 0 standalone Replies = 3 items to read.
    await expect.poll(async () => {
      const counts = await api<{ inbox?: { unreadReports: number; asks: number } }>(daemon, "/api/report/counts");
      return counts.inbox?.unreadReports;
    }, { timeout: 15_000 }).toBe(3);

    await page.goto(`${daemon.baseURL}/#/fleet`);
    await expect(page.getByRole("button", { name: /^Inbox, .*\b3 items to read$/ })).toBeVisible();

    const peer = await page.context().newPage();
    await peer.goto(`${daemon.baseURL}/#/fleet`);
    await expect(peer.getByRole("button", { name: /^Inbox, .*\b3 items to read$/ })).toBeVisible();

    // 6. Open Inbox: 3 Reports listed, 0 standalone Replies! Select the caveat-paired Report.
    const inbox = await openInbox(page);
    await expectContentClearsBorder(inbox);
    await expect(inbox.getByRole("tab", { name: /To read\s*3/ })).toBeVisible();
    await expect(repliesGroup(inbox)).toHaveCount(0);
    await expect(reportsGroup(inbox).getByRole("option")).toHaveCount(3);

    const caveatOption = reportsGroup(inbox).getByRole("option", { name: /Parser audit report/ });
    await expect(caveatOption).toContainText("+ reply");
    await caveatOption.click();

    const caveatCard = inbox.getByRole("article", { name: /Report: Parser audit report/ });
    await expect(caveatCard).toBeVisible();
    const additional = caveatCard.getByRole("region", { name: "Additional details" });
    await expect(additional).toBeVisible();
    await expect(additional).toContainText("nightly ARM64 suite is still skipped");
    await expect(additional).toContainText("Spoken playback failed before finishing.");
    await expect(caveatCard.getByRole("button", { name: "Mark read", exact: true })).toBeVisible();
    await expect(caveatCard.getByRole("button", { name: "Mark report and reply read" })).toBeVisible();
    await expect(additional.getByRole("button", { name: "Mark linked reply read" })).toBeVisible();
    await expect(additional.getByRole("button", { name: "Play linked reply" })).toBeVisible();
    await capture("focused-inbox-reports", inbox, "01-paired-report-additional-details");

    // 7. Type a draft in the paired Reply's independent composer (MUST follow original on reparenting!).
    await additional.getByRole("button", { name: "Reply or follow up on linked reply" }).click();
    const linkedReplyBox = additional.getByRole("textbox", { name: /Reply to original reply from/ });
    await expect(linkedReplyBox).toBeVisible();
    await linkedReplyBox.fill("Please rerun the ARM64 suite after image refresh.");

    // 8. Check exact-repeat paired Report: collapsed behind Show original; keyboard Enter expands it!
    await reportsGroup(inbox).getByRole("option", { name: /Release checklist/ }).click();
    const repeatCard = inbox.getByRole("article", { name: /Report: Release checklist/ });
    const repeatAdditional = repeatCard.getByRole("region", { name: "Additional details" });
    await expect(repeatAdditional).toContainText("Matching reply repeats this report.");
    const showOrig = repeatAdditional.getByRole("button", { name: "Show original" });
    await expect(showOrig).toHaveAttribute("aria-expanded", "false");
    await capture("focused-inbox-reports", inbox, "02-paired-exact-repeat-collapsed");

    await showOrig.focus();
    await page.keyboard.press("Enter");
    await expect(repeatAdditional.getByRole("button", { name: "Hide original" })).toHaveAttribute("aria-expanded", "true");
    await expect(repeatAdditional).toContainText("Release checklist verified with no exceptions.");
    // Expanding never marks read.
    await expect(inbox.getByRole("tab", { name: /To read\s*3/ })).toBeVisible();

    // 9. Standalone Report shows NO Additional details and NO joint-read button.
    await reportsGroup(inbox).getByRole("option", { name: /Standalone security review/ }).click();
    const standaloneCard = inbox.getByRole("article", { name: /Report: Standalone security review/ });
    await expect(standaloneCard.getByRole("region", { name: "Additional details" })).toHaveCount(0);
    await expect(standaloneCard.getByRole("button", { name: "Mark report and reply read" })).toHaveCount(0);

    // 10. Mark the caveat Report read ALONE -> releases the unread caveat Reply back to Replies
    // WITH our reparented draft preserved intact!
    await caveatOption.click();
    // By keyboard: the Report's own Mark read is the default, never Mark report and reply read or
    // Mark linked reply read, so the shortcut marks the Report alone.
    await expect.soft(caveatCard.getByRole("button", { name: "Mark read", exact: true })).toHaveAttribute("data-dialog-default", "true");
    await expect(caveatCard.getByRole("button", { name: "Mark report and reply read" })).not.toHaveAttribute("data-dialog-default", "true");
    await expect(additional.getByRole("button", { name: "Mark linked reply read" })).not.toHaveAttribute("data-dialog-default", "true");
    await caveatCard.getByRole("button", { name: "Mark read", exact: true }).focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(reportsGroup(inbox).getByRole("option")).toHaveCount(2);
    await expect(repliesGroup(inbox).getByRole("option")).toHaveCount(1);
    await repliesGroup(inbox).getByRole("option").first().click();
    const releasedReplyCard = inbox.getByRole("article", { name: /Reply:/ });
    await expect(releasedReplyCard).toContainText("nightly ARM64 suite is still skipped");
    await expect(releasedReplyCard.getByRole("textbox", { name: /Reply to Finch/ })).toHaveValue(
      "Please rerun the ARM64 suite after image refresh.",
    );
    await capture("focused-inbox-reports", inbox, "03-report-read-releases-caveat");

    // 11. Narrow layout on peer window: verify paired Report + Additional details render without overflow.
    await peer.setViewportSize({ width: 420, height: 800 });
    const narrowInbox = await openInbox(peer);
    await narrowInbox.getByRole("button", { name: "‹ Inbox" }).click();
    await reportsGroup(narrowInbox).getByRole("option", { name: /Release checklist/ }).click();
    await expect(narrowInbox.getByRole("button", { name: "Mark report and reply read" })).toBeVisible();
    const hasOverflow = await narrowInbox.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(hasOverflow).toBe(false);
    await capture("focused-inbox-reports", narrowInbox, "04-narrow-layout-paired-report");

    // 12. Stale replacement refusal: replace Release checklist in background, then verify a stale
    // v1 joint-read request returns 409 without retargeting v2, and the UI updates to v2!
    const wireReplies = await api<{ replies: VoiceReplyItem[] }>(daemon, "/api/voice/replies");
    const repeatReplyWire = wireReplies.replies.find((r) => r.id === reqRepeat)!;
    const staleToken = reportPairSnapshotToken(repeatReport, repeatReplyWire);

    const postV2 = await postMcpReport(daemon.baseURL, tok, {
      sessionId: session.id,
      cwd: session.cwd,
      title: "Release checklist v2",
      body: "Release checklist verified with no exceptions.",
      replaces: repeatReport.id,
    });
    expect(postV2.ok, await postV2.clone().text()).toBe(true);
    const { report: repeatV2 } = (await postV2.json()) as { report: ReportItem };
    expect(repeatV2.version).toBe(2);
    expect(repeatV2.linkedRequestId).toBe(reqRepeat);

    const staleJoint = await fetch(`${daemon.baseURL}/api/reports/${repeatReport.id}/read-with-reply`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: daemon.baseURL },
      body: JSON.stringify({ reportVersion: 1, replyId: reqRepeat, pairToken: staleToken }),
    });
    expect(staleJoint.status).toBe(409);

    // 13. Click "Mark report and reply read" on v2 in peer window -> BOTH Report and Reply clear
    // across BOTH windows simultaneously!
    await expect(narrowInbox.getByRole("article", { name: /Report: Release checklist v2/ })).toBeVisible();
    await narrowInbox.getByRole("button", { name: "Mark report and reply read" }).click();
    await expect(reportsGroup(inbox).getByRole("option", { name: /Release checklist/ })).toHaveCount(0);
    expect(replyState(daemon, reqRepeat)).toBe("handled");

    // Verify Report history via GET /api/sessions/:id/reports: permanent storage holds only Reports, never copied Reply text.
    const history = await api<{ reports: ReportItem[] }>(daemon, `/api/sessions/${encodeURIComponent(session.id)}/reports`);
    const v2Hist = history.reports.find((r) => r.id === repeatV2.id);
    expect(v2Hist?.readBy).toBe("mark-read");
    const caveatHist = history.reports.find((r) => r.id === caveatReport.id);
    expect(caveatHist?.body).not.toContain("nightly ARM64 suite");

    // 14. Live preview rollback (`focused-inbox` off): remaining standalone Report + released caveat
    // Reply remain accessible and counts stay accurate.
    await setFlag(daemon, "focused-inbox", false);
    await expect(inbox.getByRole("tab", { name: /To read\s*2/ })).toBeVisible();
    await expect(reportsGroup(inbox).getByRole("option", { name: /Standalone security review/ })).toBeVisible();
    await expect(repliesGroup(inbox).getByRole("option")).toHaveCount(1);

    await peer.close();
  } finally {
    await speaker.exit();
  }
});
