import type { Locator, Page } from "@playwright/test";
import { replyBatchSnapshotToken } from "../../src/shared/inbox/reply-groups.ts";
import type { VoiceReplyItem } from "../../src/shared/voice-replies.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { routeOnce } from "../fixtures/route-once.ts";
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

// Focused Inbox Phase 3 (`focused-inbox` + `voice-inbox-replies`):
// One accessible, up-to-date local Inbox summary per verified session conversation with complete
// originals, accurate unread counts across daemon/title-bar/tabs/windows, keyboard navigation,
// live SSE arrival preserving selection and drafts, safe snapshot batch mark-read (surviving
// concurrent arrivals and refusing stale tokens), narrow layout, and live preview rollback.

test("groups verified conversation Replies once, preserves originals and drafts across live SSE arrivals, runs safe snapshot batch read across two windows, and rolls back cleanly", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "reply-briefs", false);
  await api(daemon, "/api/voice/config", { spokenReplies: { replyFiling: "always", replyScope: "all" } }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    const { session, identity } = await prepare(page, daemon);

    // 1. File one real Reply through the fake Claude SDK session so we capture its real verified
    // `conv:<hash>` continuity key, then seed two earlier Replies in that exact conversation.
    const thirdId = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, thirdId), { timeout: 30_000 }).toBe("filed");
    const initialWire = await api<{ replies: VoiceReplyItem[] }>(daemon, "/api/voice/replies");
    const realThird = initialWire.replies.find((r) => r.id === thirdId);
    expect(realThird?.conversationKey).toMatch(/^conv:[0-9a-f]{32}$/u);
    const convKey = realThird!.conversationKey!;
    const baseAt = realThird!.filedAt - 60_000;

    withDaemonDb(daemon, (db) => {
      // Update the third reply to include a review URL and failed-playback delivery reason for the summary view.
      db.prepare(`UPDATE voice_replies
        SET written_text = 'CI passed, review https://github.com/org/repo/pull/303 when ready.',
            delivery_reason = 'playback-failed'
        WHERE request_id = ?`).run(thirdId);
      const insert = db.prepare(`INSERT INTO voice_replies (
        request_id, session_id, speaker_key, voice_id, author_name, author_spoken_name,
        channel, written_text, truncated, takeaway, state, staged_at, confirmed_at, filed_at,
        conversation_key, delivery_reason
      ) VALUES (?, ?, ?, ?, 'Finch', 'Finch', 'voice', ?, 0, ?, 'filed', ?, ?, ?, ?, ?)`);
      insert.run(
        "p3-req-1",
        session.id,
        identity.sourceKey,
        identity.voiceId,
        "Blocked on parser regression in src/shared/inbox/fold.ts. Unit suite failed on edge case.",
        "Blocked on parser regression.",
        baseAt + 1000,
        baseAt + 1000,
        baseAt + 1000,
        convKey,
        "held-during-call",
      );
      insert.run(
        "p3-req-2",
        session.id,
        identity.sourceKey,
        identity.voiceId,
        "Fixed the parser edge case and verified locally. Nightly archive job is still skipped.",
        "Fixed the parser edge case.",
        baseAt + 2000,
        baseAt + 2000,
        baseAt + 2000,
        convKey,
        "incomplete-coverage",
      );
    });

    // Post an independent Report from the same session (must count once separately from the group).
    const postReport = await fetch(`${daemon.baseURL}/mcp/reports`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
      body: JSON.stringify({
        env: {},
        sessionId: session.id,
        cwd: session.cwd,
        title: "Independent parser report",
        body: "Summary of parser findings.",
      }),
    });
    expect(postReport.ok, await postReport.text()).toBe(true);

    // Republish all filed Replies into the live registry.
    await setFlag(daemon, "focused-inbox", false);
    await setFlag(daemon, "focused-inbox", true);

    // 2. Daemon headless counts agree with browser title bar: 3 grouped Replies (1) + 1 Report (1) = 2 items to read.
    await expect.poll(async () => {
      const counts = await api<{ inbox?: { unreadReports: number; asks: number } }>(daemon, "/api/report/counts");
      return counts.inbox?.unreadReports;
    }, { timeout: 15_000 }).toBe(2);

    await page.goto(`${daemon.baseURL}/#/fleet`);
    await expect(page.getByRole("button", { name: "Inbox, 0 to answer, 2 items to read" })).toBeVisible();

    const peer = await page.context().newPage();
    await peer.goto(`${daemon.baseURL}/#/fleet`);
    await expect(peer.getByRole("button", { name: "Inbox, 0 to answer, 2 items to read" })).toBeVisible();

    // 3. Open Inbox: To read shows 2, Replies list has ONE grouped row ("3 unread replies").
    const inbox = await openInbox(page);
    await expectContentClearsBorder(inbox);
    await expect(inbox.getByRole("tab", { name: /To read\s*2/ })).toBeVisible();
    await expect(repliesGroup(inbox).getByRole("option")).toHaveCount(1);
    const groupRow = repliesGroup(inbox).getByRole("option").first();
    await expect(groupRow).toContainText("3 unread replies");
    await expect(groupRow).toContainText("CI passed");
    await groupRow.click();

    const groupCard = inbox.getByRole("article", { name: /Replies from .*: 3 unread replies/ });
    await expect(groupCard).toBeVisible();
    await expect(groupCard).toContainText("Latest");
    await expect(groupCard).toContainText("CI passed, review https://github.com/org/repo/pull/303");
    await expect(groupCard).toContainText("Conflicting updates");
    await expect(groupCard).toContainText("Earlier");
    await expect(groupCard.getByRole("region", { name: "Exceptions and caveats" })).toContainText("Spoken playback failed before finishing.");
    await expect(groupCard.getByRole("region", { name: "References" }).getByRole("link")).toHaveAttribute("href", "https://github.com/org/repo/pull/303");
    await expect(groupCard.getByRole("button", { name: "Show 3 originals" })).toHaveAttribute("aria-expanded", "false");
    await expect(groupCard.getByRole("button", { name: "Mark 3 read" })).toBeVisible();
    await capture("focused-inbox-summaries", inbox, "01-grouped-summary-desktop");

    // Mark 3 read is the conversation card's Cmd+Enter default (the operator's decision, pressed in
    // `inbox-reply-cmd-enter.spec.ts`); this flow keeps the group intact, so it is not pressed here.
    await expect(groupCard.getByRole("button", { name: "Mark 3 read" })).toHaveAttribute("data-dialog-default", "keep-open");
    await expect(repliesGroup(inbox).getByRole("option")).toHaveCount(1);

    // 4. Expand originals with keyboard (never marks read), verify per-original Play leaves count intact,
    // select original #2, and type an unsent draft.
    const showOriginals = groupCard.getByRole("button", { name: "Show 3 originals" });
    await showOriginals.focus();
    await page.keyboard.press("Enter");
    await expect(groupCard.getByRole("button", { name: "Hide 3 originals" })).toHaveAttribute("aria-expanded", "true");
    const originalsRegion = groupCard.getByRole("region", { name: "Original replies (3)" });
    await expect(originalsRegion).toBeVisible();
    await expect(originalsRegion).toContainText("Blocked on parser regression");
    await expect(originalsRegion).toContainText("Fixed the parser edge case");
    await expect(originalsRegion).toContainText("CI passed");

    await originalsRegion.getByRole("button", { name: "Play reply 1 of 3" }).click();
    await expect(groupCard.getByRole("button", { name: "Mark 3 read" })).toBeVisible();

    await originalsRegion.getByRole("button", { name: "Select reply 2 of 3 to reply or follow up" }).click();
    const replyBox = originalsRegion.getByRole("textbox", { name: /Reply to Finch/ });
    await expect(replyBox).toBeVisible();
    await replyBox.fill("Keep this draft across live arrivals");
    await capture("focused-inbox-summaries", inbox, "02-expanded-originals-desktop");

    // 5. File a REAL 4th Reply in the SAME conversation over live SSE:
    // selection stays on the same group card, originals stay expanded, the draft on Reply #2 stays
    // untouched, and the button updates to Mark 4 read while To read stays 2!
    const fourthId = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, fourthId), { timeout: 30_000 }).toBe("filed");
    const groupCard4 = inbox.getByRole("article", { name: /Replies from .*: 4 unread replies/ });
    await expect(groupCard4.getByRole("button", { name: "Mark 4 read" })).toBeVisible({ timeout: 15_000 });
    await expect(groupCard4.getByRole("button", { name: "Hide 4 originals" })).toHaveAttribute("aria-expanded", "true");
    await expect(inbox.getByRole("tab", { name: /To read\s*2/ })).toBeVisible();
    await expect(
      groupCard4.getByRole("region", { name: "Original replies (4)" }).getByRole("textbox", { name: /Reply to Finch/ }),
    ).toHaveValue("Keep this draft across live arrivals");

    // 6. Snapshot batch read for the FIRST 3 captured IDs while the 4th is live:
    // - Stale snapshot token is refused (409) with zero side effects.
    // - Valid snapshot for the first 3 clears ONLY those 3 while the 4th survives unread!
    // - The draft on p3-req-2 is preserved in Saved reply drafts (never retargeted!).
    const wireNow = await api<{ replies: VoiceReplyItem[] }>(daemon, "/api/voice/replies");
    const firstThree = wireNow.replies.filter((r) => ["p3-req-1", "p3-req-2", thirdId].includes(r.id));
    expect(firstThree).toHaveLength(3);

    const staleResp = await fetch(`${daemon.baseURL}/api/voice/replies/read-batch`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: daemon.baseURL },
      body: JSON.stringify({
        ids: firstThree.map((r) => r.id),
        groupKey: convKey,
        snapshotToken: "v1:" + "0".repeat(64),
      }),
    });
    expect(staleResp.status).toBe(409);

    const batchResp = await fetch(`${daemon.baseURL}/api/voice/replies/read-batch`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: daemon.baseURL },
      body: JSON.stringify({
        ids: firstThree.map((r) => r.id),
        groupKey: convKey,
        snapshotToken: replyBatchSnapshotToken(convKey, firstThree),
      }),
    });
    const batchRaw = await batchResp.text();
    expect(batchResp.ok, batchRaw).toBe(true);
    const batchBody = JSON.parse(batchRaw) as { clearedIds: string[]; alreadyHandledIds: string[] };
    expect(batchBody.clearedIds.sort()).toEqual(["p3-req-1", "p3-req-2", thirdId].sort());

    await expect(inbox.getByRole("region", { name: "Saved reply drafts" })).toContainText("Keep this draft across live arrivals");
    await inbox.getByRole("button", { name: "Dismiss draft" }).click();
    await expect(repliesGroup(inbox).getByRole("option")).toHaveCount(1);
    // From here on the title-bar name is matched on the Phase 3 figure only: an unrelated "Change this session's intent?"
    // review can arrive from the fake classifier at any moment and adds an ask to the name.
    await expect(peer.getByRole("button", { name: /^Inbox, .*\b2 items to read$/ })).toBeVisible();

    // 7. File a 5th reply so we have 2 unread Replies in the group, verify live preview rollback
    // (2 Replies + 1 Report = 3 unread reports when off, 2 items to read when on), narrow layout,
    // and UI Mark 2 read syncing across both windows!
    const fifthId = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, fifthId), { timeout: 30_000 }).toBe("filed");

    await setFlag(daemon, "focused-inbox", false);
    await expect(peer.getByRole("button", { name: /^Inbox, .*\b3 unread reports$/ })).toBeVisible();
    await expect.poll(async () => {
      const counts = await api<{ inbox?: { unreadReports: number } }>(daemon, "/api/report/counts");
      return counts.inbox?.unreadReports;
    }, { timeout: 15_000 }).toBe(3);

    await setFlag(daemon, "focused-inbox", true);
    await expect(peer.getByRole("button", { name: /^Inbox, .*\b2 items to read$/ })).toBeVisible();

    await peer.setViewportSize({ width: 420, height: 800 });
    const narrowInbox = await openInbox(peer);
    // The narrow layout opens on whichever entry is first, which is a question when the fake classifier's
    // intent review has arrived. Go back to the list and pick the Replies group, so the step does not depend on it.
    await narrowInbox.getByRole("button", { name: "‹ Inbox" }).click();
    await repliesGroup(narrowInbox).getByRole("option").first().click();
    await expect(narrowInbox.getByRole("button", { name: "Mark 2 read" })).toBeVisible();
    const hasHorizontalOverflow = await narrowInbox.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(hasHorizontalOverflow).toBe(false);
    await capture("focused-inbox-summaries", narrowInbox, "03-narrow-layout");

    await narrowInbox.getByRole("button", { name: "Mark 2 read" }).click();
    await expect(narrowInbox.getByRole("button", { name: "Mark 2 read" })).toHaveCount(0);
    await expect(narrowInbox.getByRole("tab", { name: /To read\s*1/ })).toBeVisible();
    await narrowInbox.getByRole("button", { name: /Close/ }).click();
    await expect(peer.getByRole("button", { name: /^Inbox, .*\b1 item to read$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Inbox, .*\b1 item to read$/ })).toBeVisible();

    await peer.close();
  } finally {
    await speaker.exit();
  }
});

// The controls that guard a wrong or half-finished action: a reply from a session that is gone says
// its history is unavailable, a reply to a changed conversation waits for an explicit confirmation
// and then carries it, and a batch the daemon did not answer offers Retry remaining for the same
// captured Replies. The refusals are stubbed at the route so each outcome is exact; the server side
// of each (`target-changed`, the batch refusals) is covered by the route tests.
test("a gone session says its history is unavailable, a changed conversation asks before a reply is sent, and Retry remaining finishes a batch the daemon did not answer", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  await setFlag(daemon, "inbox-title-bar", true);
  await setFlag(daemon, "focused-inbox", true);
  await setFlag(daemon, "reply-briefs", false);
  await api(daemon, "/api/voice/config", { spokenReplies: { replyFiling: "always", replyScope: "all" } }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    const { session, identity } = await prepare(page, daemon);
    const firstId = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, firstId), { timeout: 30_000 }).toBe("filed");
    const wire = await api<{ replies: VoiceReplyItem[] }>(daemon, "/api/voice/replies");
    const real = wire.replies.find((r) => r.id === firstId);
    expect(real?.conversationKey).toMatch(/^conv:[0-9a-f]{32}$/u);
    const convKey = real!.conversationKey!;
    const baseAt = real!.filedAt - 60_000;

    withDaemonDb(daemon, (db) => {
      const insert = db.prepare(`INSERT INTO voice_replies (
        request_id, session_id, speaker_key, voice_id, author_name, author_spoken_name,
        channel, written_text, truncated, takeaway, state, staged_at, confirmed_at, filed_at,
        conversation_key
      ) VALUES (?, ?, ?, ?, ?, ?, 'voice', ?, 0, ?, 'filed', ?, ?, ?, ?)`);
      for (const [id, text, at] of [
        ["rr-req-1", "Checked the parser fix on the release branch.", baseAt + 1000],
        ["rr-req-2", "Waiting on the nightly archive job.", baseAt + 2000],
      ] as const) {
        insert.run(id, session.id, identity.sourceKey, identity.voiceId, "Finch", "Finch", text, text, at, at, at, convKey);
      }
      // A Reply whose session is no longer anywhere in the fleet, in a conversation of its own.
      insert.run(
        "rr-gone", "sdk:gone-heron", "session:sdk:gone-heron", identity.voiceId, "Heron", "Heron",
        "Finished the migration and left the notes in the PR.", "Finished the migration.",
        baseAt + 3000, baseAt + 3000, baseAt + 3000, `conv:${"ab".repeat(16)}`,
      );
    });
    // Republish every filed Reply into the live registry.
    await setFlag(daemon, "focused-inbox", false);
    await setFlag(daemon, "focused-inbox", true);

    await page.goto(`${daemon.baseURL}/#/fleet`);
    const inbox = await openInbox(page);
    await expect(repliesGroup(inbox).getByRole("option")).toHaveCount(2);

    // 1. A Reply from a session that has ended says so, and still shows the stored copy.
    await repliesGroup(inbox).getByRole("option").filter({ hasText: "Heron" }).click();
    await expect(inbox.getByText(/Conversation history is no longer available in this window/)).toBeVisible();
    await expect(inbox.getByRole("article", { name: /from Heron/ })).toContainText("Finished the migration and left the notes in the PR.");

    // 2. A reply to a conversation that changed waits for confirmation, then carries it.
    await repliesGroup(inbox).getByRole("option").filter({ hasText: "3 unread replies" }).click();
    const groupCard = inbox.getByRole("article", { name: /Replies from .*: 3 unread replies/ });
    await groupCard.getByRole("button", { name: "Show 3 originals" }).click();
    const originals = groupCard.getByRole("region", { name: "Original replies (3)" });
    await originals.getByRole("button", { name: "Select reply 3 of 3 to reply or follow up" }).click();
    await originals.getByRole("textbox", { name: /Reply to Finch/ }).fill("Check the release branch too.");

    const changed = "The originating conversation changed. Finch is now running in \"Finch Run 2\". Confirm handoff before sending.";
    // The daemon names the live session as the new target; the card only shows its guard for that
    // session, so the stub answers with it and the assertions below pin what the card sent and when.
    //
    // Each stub is a `routeOnce`, never `page.route(..., { times: 1 })`. A `times` route that is used
    // up leaves the page with no routes, and Playwright then clears interception without waiting for
    // it. The next stub's registration can reach Playwright's server while that clear is still running.
    // The server then keeps its old interceptor state, and the clear finishing drops the new stub. The
    // `read-batch` 503 below went to the daemon that way, which really marked the group read, so
    // "The daemon is busy." never appeared (see `e2e/specs/route-once.spec.ts`).
    let firstSend: unknown;
    await routeOnce(page, "**/api/voice/replies/*/reply", (route) => {
      firstSend = route.request().postDataJSON();
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: changed, code: "target-changed", currentTargetSessionId: session.id, currentTargetName: "Finch Run 2" }),
      });
    });
    await originals.getByRole("button", { name: "Send reply" }).click();
    await expect(originals.getByText(changed)).toBeVisible();
    await expect(originals.getByRole("alert")).toHaveText("Not sent. Allow the send to Finch Run 2 first.");
    // Nothing was confirmed before the operator allowed it.
    expect(firstSend).toMatchObject({ text: "Check the release branch too." });
    expect(firstSend).not.toHaveProperty("confirmTargetSessionId");
    await expect(originals.getByRole("button", { name: "Send reply" })).toBeDisabled();
    await expect(originals.getByRole("textbox", { name: /Reply to Finch/ })).toHaveValue("Check the release branch too.");

    await routeOnce(page, "**/api/voice/replies/*/reply", (route) => route.fulfill({
      status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }),
    }));
    const resent = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/reply"));
    await originals.getByRole("button", { name: /Allow send to Finch Run 2/ }).click();
    await expect(originals.getByRole("button", { name: "Send reply" })).toBeEnabled();
    await originals.getByRole("button", { name: "Send reply" }).click();
    expect((await resent).postDataJSON()).toMatchObject({ text: "Check the release branch too.", confirmTargetSessionId: session.id });

    // 3. A batch the daemon did not answer offers Retry remaining for the same captured Replies.
    await routeOnce(page, "**/api/voice/replies/read-batch", (route) => route.fulfill({
      status: 503, contentType: "application/json", body: JSON.stringify({ error: "The daemon is busy." }),
    }));
    await groupCard.getByRole("button", { name: "Mark 3 read" }).click();
    await expect(groupCard.getByText("The daemon is busy.")).toBeVisible();
    await expect(groupCard.getByRole("button", { name: "Retry remaining (3)" })).toBeVisible();
    expect(await replyState(daemon, firstId)).toBe("filed");

    await groupCard.getByRole("button", { name: "Retry remaining (3)" }).click();
    await expect(repliesGroup(inbox).getByRole("option").filter({ hasText: "3 unread replies" })).toHaveCount(0);
    await expect.poll(() => replyState(daemon, firstId), { timeout: 15_000 }).toBe("handled");
    await expect(repliesGroup(inbox).getByRole("option").filter({ hasText: "Heron" })).toHaveCount(1);
  } finally {
    await speaker.exit();
  }
});
