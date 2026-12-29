import type { Session } from "../../src/shared/types.ts";
import type { CallHoldList } from "../../src/shared/voice-call-holds.ts";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect } from "../fixtures/test.ts";
import { api, capture, confirmed, enable, heard, openInbox, prepare, repliesGroup, replyState, send, setFlag, test } from "../fixtures/voice-replies.ts";
import { beSpeaker, voiceToken } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// Focused Inbox Phase 2 (`focused-inbox` + `voice-inbox-replies`): verified speech delivery
// reasons, held-playback duplicate clearance with server-only proof, preserved reply drafts in a
// second window without retargeting, Every reply retention, D1 Report preservation guard, narrow
// layout, and live preview rollback.

function callDetector(daemon: DaemonHandle) {
  let renew: ReturnType<typeof setInterval> | undefined;
  const report = async (callActive: boolean) => {
    const response = await fetch(daemon.baseURL + "/voice/shell-report", {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
      body: JSON.stringify({ callActive, reportedAtHostUs: voiceHostTimeUs() }),
    });
    expect(response.ok, await response.text()).toBe(true);
  };
  let renewalFailure: unknown;
  return {
    async start() {
      await report(true);
      renew = setInterval(() => void report(true).catch(error => { renewalFailure ??= error; }), 4000);
    },
    async end() {
      clearInterval(renew);
      renew = undefined;
      await report(false);
      if (renewalFailure) throw renewalFailure;
    },
    stop() { clearInterval(renew); },
  };
}

test("held playback clears its proven duplicate under unspoken, preserves a peer window draft without retargeting, keeps Every reply, and rolls back cleanly", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "report-briefs", false);
  await setFlag(daemon, "reply-briefs", false);
  // Typed requests during a call are diverted before handoff, so widen scope to all requests here.
  await api(daemon, "/api/voice/config", { spokenReplies: { replyScope: "all" } }, "PUT");
  const speaker = await beSpeaker(daemon);
  const call = callDetector(daemon);
  try {
    const { session } = await prepare(page, daemon);

    // 1. Start a call, then ask a direct question whose spoken version covers the written final.
    await call.start();
    const heldReq = await send(daemon, session, "Did the probe pass? This is the spoken adapter probe. Answer aloud.");
    await expect.poll(() => replyState(daemon, heldReq), { timeout: 30_000 }).toBe("filed");

    // Held line is stored for after the call and carries NO server-only proof fields over HTTP.
    await expect.poll(async () => (await api<CallHoldList>(daemon, "/api/voice/held")).lines.length, { timeout: 15_000 }).toBe(1);
    const heldList = await api<CallHoldList>(daemon, "/api/voice/held");
    for (const line of heldList.lines) {
      const leaked = Object.keys(line).filter(k => /proof|request|fingerprint|conversation|filing|coverage/iu.test(k));
      expect(leaked).toEqual([]);
    }
    await call.end();

    // Wire item exposes only opaque conversationKey and safe deliveryReason.
    const wire = await api<{ replies: Array<{ id: string; conversationKey?: string; deliveryReason?: string }> }>(daemon, "/api/voice/replies");
    const wireReply = wire.replies.find(item => item.id === heldReq);
    expect(wireReply?.conversationKey).toMatch(/^conv:[0-9a-f]{32}$/u);
    expect(wireReply?.deliveryReason).toBe("held-during-call");

    // Open Inbox in window 1 and verify the safe delivery reason is rendered.
    const inbox = await openInbox(page);
    await repliesGroup(inbox).getByRole("option").first().click();
    const card = inbox.getByRole("article", { name: /Reply: The probe passed\./u });
    await expect(card).toContainText("Held during a call. Written reply saved here.");
    await capture("focused-inbox-phase2", inbox, "held-reply-reason-desktop");

    // Open a peer window and type an unsent draft on that Reply before held playback clears it.
    const peer = await page.context().newPage();
    await peer.goto(daemon.baseURL + "/#/fleet");
    const peerInbox = await openInbox(peer);
    await repliesGroup(peerInbox).getByRole("option").first().click();
    const peerBox = peerInbox.getByRole("textbox", { name: "Reply to Finch" });
    await peerBox.fill("Please double-check the migration logs.");
    await expect(peerBox).toHaveValue("Please double-check the migration logs.");

    // Play the held reply completely from Settings > Voice > Recently heard in window 1.
    await page.keyboard.press("Escape");
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const heldPanel = page.getByRole("region", { name: "Held replies" });
    await expect(heldPanel.getByRole("button", { name: "Play all" })).toBeEnabled();
    await heldPanel.getByRole("button", { name: "Play all" }).click();

    // Proven complete held playback clears the duplicate Reply with handled_by = 'held-playback'.
    await expect.poll(() => replyState(daemon, heldReq), { timeout: 30_000 }).toBe("handled");
    const handledBy = withDaemonDb(daemon, db =>
      (db.prepare("SELECT handled_by FROM voice_replies WHERE request_id = ?").get(heldReq) as { handled_by: string | null } | undefined)?.handled_by ?? null);
    expect(handledBy).toBe("held-playback");

    // Peer window preserves the unsent draft separately with a safe reason and never retargets.
    const savedRegion = peerInbox.getByRole("region", { name: "Saved reply drafts" });
    await expect(savedRegion).toBeVisible({ timeout: 15_000 });
    await expect(savedRegion).toContainText("Saved draft for Finch");
    await expect(savedRegion).toContainText("Cleared after held spoken playback finished.");
    await expect(savedRegion).toContainText("Nothing was sent to another reply.");
    await expect(savedRegion.getByRole("textbox", { name: "Saved draft for Finch" })).toHaveValue("Please double-check the migration logs.");
    await expect(savedRegion.getByRole("button", { name: "Open conversation" })).toBeVisible();
    await capture("focused-inbox-phase2", peerInbox, "preserved-draft-after-held-playback");

    await savedRegion.getByRole("button", { name: "Dismiss draft" }).click();
    await expect(savedRegion).toHaveCount(0);
    await peer.close();

    // 2. Under Every reply (`always`), held replay MUST NOT clear the written original.
    await api(daemon, "/api/voice/config", { spokenReplies: { replyFiling: "always" } }, "PUT");
    await call.start();
    const alwaysReq = await send(daemon, session, "Did the probe pass? This is the spoken adapter probe again. Answer aloud.");
    await expect.poll(() => replyState(daemon, alwaysReq), { timeout: 30_000 }).toBe("filed");
    await expect.poll(async () => (await api<CallHoldList>(daemon, "/api/voice/held")).summary.unread, { timeout: 15_000 }).toBe(1);
    await call.end();
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    await expect(heldPanel.getByRole("button", { name: "Play all" })).toBeEnabled();
    await heldPanel.getByRole("button", { name: "Play all" }).click();
    await expect.poll(async () => (await api<CallHoldList>(daemon, "/api/voice/held")).summary.unread, { timeout: 30_000 }).toBe(0);
    expect(replyState(daemon, alwaysReq)).toBe("filed");

    // 3. Narrow layout + live preview rollback: turning focused-inbox off hides delivery reason without erasing the Reply.
    await page.setViewportSize({ width: 700, height: 820 });
    const narrowInbox = await openInbox(page);
    const narrowCard = narrowInbox.getByRole("article", { name: /Reply: The probe passed\./u });
    await expect(narrowCard.or(repliesGroup(narrowInbox).getByRole("option").first())).toBeVisible({ timeout: 15_000 });
    if (!(await narrowCard.isVisible())) {
      await repliesGroup(narrowInbox).getByRole("option").first().click();
    }
    await expect(narrowCard).toContainText("Held during a call. Written reply saved here.");
    await capture("focused-inbox-phase2", narrowInbox, "narrow-reply-reason");

    await setFlag(daemon, "focused-inbox", false);
    await expect(narrowCard).not.toContainText("Held during a call. Written reply saved here.");
    await expect(narrowCard).toContainText("The probe passed.");
    expect(replyState(daemon, alwaysReq)).toBe("filed");

    await setFlag(daemon, "focused-inbox", true);
    await expect(narrowCard).toContainText("Held during a call. Written reply saved here.");
  } finally {
    call.stop();
    await speaker.exit();
  }
});

test("D1 preservation guard keeps a Reply visible alongside a bound Report under focused-inbox", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "report-briefs", false);
  await setFlag(daemon, "reply-briefs", false);
  // Typed requests during a call are diverted before handoff, so widen scope to all requests here.
  await api(daemon, "/api/voice/config", { spokenReplies: { replyScope: "all" } }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    const { session } = await prepare(page, daemon);

    // File a Reply from a work request, then bind a Report to it via reportPosted / post_report.
    const reqId = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, reqId), { timeout: 30_000 }).toBe("filed");

    const post = await fetch(daemon.baseURL + "/mcp/reports", {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
      body: JSON.stringify({
        sessionId: session.id,
        cwd: session.cwd,
        env: {},
        title: "CI probe report",
        body: "Summary posted for operator review.",
      }),
    });
    expect(post.ok, await post.text()).toBe(true);

    // Both the Reply and the Report remain visible in the Inbox.
    const inbox = await openInbox(page);
    await expect(repliesGroup(inbox).getByRole("option")).toHaveCount(1);
    await expect(inbox.getByRole("group", { name: "Reports" }).getByRole("option")).toHaveCount(1);
    await capture("focused-inbox-phase2", inbox, "report-and-reply-preserved");
  } finally {
    await speaker.exit();
  }
});

test("storage failure notice is reachable in an empty Inbox, hides the link when the session ends, survives restart until dismissed, and syncs Dismiss across windows", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "report-briefs", false);
  await setFlag(daemon, "reply-briefs", false);
  await api(daemon, "/api/voice/config", { spokenReplies: { replyScope: "all" } }, "PUT");
  const speaker = await beSpeaker(daemon);
  const dropTrigger = () => {
    try {
      withDaemonDb(daemon, db => { db.exec("DROP TRIGGER IF EXISTS fail_voice_replies_insert"); });
    } catch { /* ignore on teardown */ }
  };
  try {
    const { session } = await prepare(page, daemon);

    // No Reports or Replies exist in the Inbox: the delivery failure notice must be discoverable
    // and openable on its own when the Inbox is otherwise empty.
    withDaemonDb(daemon, db => {
      db.exec(`CREATE TRIGGER fail_voice_replies_insert BEFORE INSERT ON voice_replies
        BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
    });

    const failReq = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    const peer = await page.context().newPage();
    await peer.goto(daemon.baseURL + "/#/fleet");

    // Wait for bounded retry exhaustion and the topbar failure entry point in both windows.
    const failureTrigger = page.getByRole("button", { name: /1 reply failed/i });
    const peerFailureTrigger = peer.getByRole("button", { name: /1 reply failed/i });
    await expect(failureTrigger).toBeVisible({ timeout: 45_000 });
    await expect(peerFailureTrigger).toBeVisible({ timeout: 15_000 });

    await failureTrigger.click();
    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(inbox).toBeVisible();
    await peerFailureTrigger.click();
    const peerInbox = peer.getByRole("dialog", { name: "Attention inbox" });
    await expect(peerInbox).toBeVisible();

    const failures = inbox.getByRole("region", { name: "Reply delivery failures" });
    const peerFailures = peerInbox.getByRole("region", { name: "Reply delivery failures" });
    await expect(failures).toBeVisible({ timeout: 15_000 });
    await expect(peerFailures).toBeVisible({ timeout: 15_000 });
    await expect(failures).toContainText("Could not save a reply from Finch to the inbox. Open the conversation to read it.");
    await expect(failures).not.toContainText("The probe passed.");
    expect(replyState(daemon, failReq)).toBeNull();

    const openConv = failures.getByRole("button", { name: "Open conversation" });
    await expect(openConv).toBeVisible();
    await capture("focused-inbox-phase2", inbox, "delivery-failure-notice");

    // Clicking Open conversation closes the Inbox and navigates to Finch's live conversation.
    await openConv.click();
    await expect(inbox).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText("Finch on builds").first()).toBeVisible({ timeout: 10_000 });

    // Re-open the Inbox via the failure entry point, then end Finch's session so it is no longer live.
    await failureTrigger.click();
    const reopenedInbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(reopenedInbox).toBeVisible();
    const reopenedFailures = reopenedInbox.getByRole("region", { name: "Reply delivery failures" });
    await expect(reopenedFailures.getByRole("button", { name: "Open conversation" })).toBeVisible();

    await api(daemon, "/api/sessions/" + encodeURIComponent(session.id) + "/kill", {});
    await expect.poll(
      async () => (await api<Session[]>(daemon, "/api/sessions")).some(s => s.id === session.id),
      { timeout: 30_000 },
    ).toBe(false);

    // Unavailable session removes the Open conversation control and stops directing the operator
    // to an unreachable conversation while keeping the notice and Dismiss.
    await expect(reopenedFailures).toBeVisible();
    await expect(reopenedFailures).toContainText("Could not save a reply from Finch to the inbox. That conversation is no longer open.");
    await expect(reopenedFailures).not.toContainText("Open the conversation to read it.");
    await expect(reopenedFailures.getByRole("button", { name: "Open conversation" })).toHaveCount(0);
    await expect(reopenedFailures.getByRole("button", { name: "Dismiss" })).toBeVisible();
    await expect(peerFailures).toContainText("Could not save a reply from Finch to the inbox. That conversation is no longer open.");
    await expect(peerFailures.getByRole("button", { name: "Open conversation" })).toHaveCount(0);
    await capture("focused-inbox-phase2", reopenedInbox, "delivery-failure-session-gone");

    // Restart the daemon while the notice is still undismissed: reload page so it has zero stale
    // pre-restart React state and must hydrate the notice strictly from the restarted daemon's
    // snapshot, while peer stays open and reconnects over SSE.
    dropTrigger();
    await speaker.exit();
    await daemon.shutdown();
    await daemon.restart();
    await page.reload();
    const restartedFailureTrigger = page.getByRole("button", { name: /1 reply failed/i });
    await expect(restartedFailureTrigger).toBeVisible({ timeout: 30_000 });
    await restartedFailureTrigger.click();
    const restartedInbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(restartedInbox).toBeVisible();
    const restartedFailures = restartedInbox.getByRole("region", { name: "Reply delivery failures" });
    await expect(restartedFailures).toBeVisible({ timeout: 15_000 });
    await expect(peerFailures).toBeVisible({ timeout: 15_000 });
    await expect(restartedFailures).toContainText("Could not save a reply from Finch to the inbox. That conversation is no longer open.");
    await expect(restartedFailures).not.toContainText("Open the conversation to read it.");
    await expect(restartedFailures).not.toContainText("The probe passed.");
    await expect(restartedFailures.getByRole("button", { name: "Open conversation" })).toHaveCount(0);
    await expect(restartedFailures.getByRole("button", { name: "Dismiss" })).toBeVisible();

    // Dismissing calls DELETE /api/voice/replies/failures/:id and clears both the notice and topbar entry point in both windows.
    const dismissResponse = page.waitForResponse(
      r => r.url().includes("/api/voice/replies/failures/") && r.request().method() === "DELETE",
    );
    await restartedFailures.getByRole("button", { name: "Dismiss" }).click();
    expect((await dismissResponse).ok()).toBe(true);
    await expect(restartedFailures).toHaveCount(0, { timeout: 15_000 });
    await expect(peerFailures).toHaveCount(0, { timeout: 15_000 });
    await expect(restartedFailureTrigger).toHaveCount(0, { timeout: 15_000 });
    await expect(peerFailureTrigger).toHaveCount(0, { timeout: 15_000 });

    // Restart the daemon again: dismissal must survive restart too.
    await daemon.shutdown();
    await daemon.restart();
    await page.reload();
    await expect(page.getByText("Fleet").first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: /reply failed/i })).toHaveCount(0);
    await peer.close();
  } finally {
    dropTrigger();
    await speaker.exit().catch(() => {});
  }
});

test("reconnecting after a drafted Reply disappears preserves the missing Reply's draft while keeping a surviving Reply's draft intact", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "report-briefs", false);
  await setFlag(daemon, "reply-briefs", false);
  await api(daemon, "/api/voice/config", { spokenReplies: { replyScope: "all" } }, "PUT");
  const speaker = await beSpeaker(daemon);
  const call = callDetector(daemon);
  try {
    const { session } = await prepare(page, daemon);

    // File Reply 1 via call hold and Reply 2 via normal work cue so each has a distinct reason.
    await call.start();
    const clearedReq = await send(daemon, session, "Did the probe pass? This is the spoken adapter probe. Answer aloud.");
    await expect.poll(() => replyState(daemon, clearedReq), { timeout: 30_000 }).toBe("filed");
    await expect.poll(async () => (await api<CallHoldList>(daemon, "/api/voice/held")).lines.length, { timeout: 15_000 }).toBe(1);
    await call.end();

    const survivingReq = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, survivingReq), { timeout: 30_000 }).toBe("filed");

    // Draft replies on BOTH items in the open Inbox (grouped under one verified conversation row).
    const inbox = await openInbox(page);
    const options = repliesGroup(inbox).getByRole("option");
    await expect(options).toHaveCount(1, { timeout: 15_000 });
    await options.first().click();
    await inbox.getByRole("button", { name: "Show 2 originals" }).click();
    const originalsRegion = inbox.getByRole("region", { name: "Original replies (2)" });
    await expect(originalsRegion).toBeVisible();

    for (const ordinal of [1, 2]) {
      await originalsRegion.getByRole("button", { name: `Select reply ${ordinal} of 2 to reply or follow up` }).click();
      const selectedCard = originalsRegion.getByRole("article");
      const box = selectedCard.getByRole("textbox", { name: "Reply to Finch" });
      const text = await selectedCard.innerText();
      if (text.includes("Held during a call")) {
        await box.fill("Draft preserved across reconnect snapshot.");
      } else {
        await box.fill("Draft kept on surviving reply.");
      }
    }

    // Stop the daemon so the browser genuinely disconnects and misses any live removal event,
    // settle clearedReq in SQLite while down, then restart so the browser reconciles via snapshot.
    await speaker.exit();
    await daemon.shutdown();
    withDaemonDb(daemon, db => {
      db.prepare("UPDATE voice_replies SET state = 'handled', handled_at = ?, handled_by = 'held-playback', held_line_id = NULL WHERE request_id = ?")
        .run(Date.now(), clearedReq);
    });
    await daemon.restart();

    // On SSE reconnect, the replacement snapshot omits clearedReq and keeps survivingReq.
    const savedRegion = inbox.getByRole("region", { name: "Saved reply drafts" });
    await expect(savedRegion).toBeVisible({ timeout: 30_000 });
    await expect(savedRegion).toContainText("Removed from the inbox.");
    await expect(savedRegion).toContainText("Nothing was sent to another reply.");
    await expect(savedRegion.getByRole("textbox", { name: "Saved draft for Finch" })).toHaveValue("Draft preserved across reconnect snapshot.");
    await expect(repliesGroup(inbox).getByRole("option")).toHaveCount(1, { timeout: 15_000 });
    await repliesGroup(inbox).getByRole("option").first().click();
    await expect(inbox.getByRole("textbox", { name: "Reply to Finch" })).toHaveValue("Draft kept on surviving reply.");
    await capture("focused-inbox-phase2", inbox, "reconnect-preserved-draft");
  } finally {
    call.stop();
    await speaker.exit().catch(() => {});
  }
});

test("under focused-inbox and unspoken, a completed paraphrased covers:true reply suppresses from Inbox Replies while a visual-block reply remains present", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "report-briefs", false);
  await setFlag(daemon, "reply-briefs", false);
  await api(daemon, "/api/voice/config", { spokenReplies: { replyFiling: "unspoken", replyScope: "voice-and-cued" } }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    const { session, identity } = await prepare(page, daemon);

    // 1. Paraphrased & formatted Sidekick confirmation with covers: true suppresses after unmuted playback finishes.
    const paraphrasedSpoken = "Done. I opened the archived Local Inspector failure investigation scout report in your default browser.";
    const paraphrasedWritten = "Opened the archived Investigate recent Local Inspector failures scout report (report.html) in your default browser.";
    const paraphrasedReq = await send(daemon, session, "E2E_SPOKEN_REPLY:" + JSON.stringify({
      kind: "information",
      covers: true,
      takeaway: paraphrasedSpoken,
      writtenAnswer: paraphrasedWritten,
    }) + "\nAnswer aloud.");
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 }).toEqual({
      voice: identity.voiceId,
      text: paraphrasedSpoken,
    });
    await expect.poll(() => confirmed(daemon, paraphrasedReq), { timeout: 15_000 }).not.toBeNull();
    await expect.poll(() => replyState(daemon, paraphrasedReq), { timeout: 5_000 }).toBeNull();

    // 2. Comparable attested reply holding a fenced code block still files into Inbox Replies.
    const visualSpoken = "CI passed on the branch. Here is the test command.";
    const visualWritten = "CI passed on the branch.\n\n```sh\nnpm test\n```";
    const visualReq = await send(daemon, session, "E2E_SPOKEN_REPLY:" + JSON.stringify({
      kind: "information",
      covers: true,
      takeaway: visualSpoken,
      writtenAnswer: visualWritten,
    }) + "\nAnswer aloud.");
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 }).toEqual({
      voice: identity.voiceId,
      text: visualSpoken + " More is in your inbox.",
    });
    await expect.poll(() => replyState(daemon, visualReq), { timeout: 15_000 }).toBe("filed");
    expect(replyState(daemon, paraphrasedReq)).toBeNull();

    // 3. Rendered Inbox shows only the visual-block reply and omits the suppressed paraphrased reply.
    const inbox = await openInbox(page);
    const replies = repliesGroup(inbox);
    await expect(replies.getByRole("option")).toHaveCount(1, { timeout: 15_000 });
    await expect(replies).toContainText("CI passed on the branch.");
    await expect(replies).not.toContainText("Opened the archived");
    await replies.getByRole("option").first().click();
    const card = inbox.getByRole("article", { name: /Reply: CI passed on the branch\./u });
    await expect(card).toContainText("Written reply includes details that were not spoken.");
    await card.getByRole("button", { name: "Show full text" }).click();
    await expect(card).toContainText("npm test");
    await capture("focused-inbox-phase2", inbox, "unspoken-paraphrase-suppressed-visual-retained");
  } finally {
    await speaker.exit();
  }
});
