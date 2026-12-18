import type { Page } from "@playwright/test";
import { resolvedSessionIntent } from "../../src/shared/goal.ts";
import type { ReviewItem, SessionGoal } from "../../src/shared/types.ts";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { api, dispatch, intentRead, sendMessage, setFlag } from "../fixtures/intent.ts";

// A proposal whose wording is the session's intent asks the operator nothing (docs/sessions.md,
// "Intent cards"). A card that was filed before that rule is withdrawn when the editable-intent flag
// turns on or sessions are observed after a restart, and it leaves the Inbox and its counts. The
// classifier's `unclear` card is a question, not a proposal, so the same sweep leaves it alone.

test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20" } });

/** The classifier's card, which an `unclear` verdict files, and Foreman's. */
const QUESTION_CARD = /Change this session's intent\?/;
const FOREMAN_CARD = /Foreman thinks this session's intent is out of date/;

async function openInbox(page: Page) {
  await page.locator("body").click({ position: { x: 5, y: 300 } });
  await page.keyboard.press("i");
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toBeVisible();
  return inbox;
}

function reviewStatus(daemon: DaemonHandle, reviewId: string): Promise<string | undefined> {
  return api<ReviewItem[]>(daemon, "/api/reviews").then((reviews) => reviews.find((review) => review.id === reviewId)?.status);
}

test("a no-op card filed before the rule is withdrawn from the Inbox, and an unclear card stays", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon, "inbox-title-bar", true);

  // One session with the question: an unmarked follow-up reads as `unclear`, so its card holds the
  // current wording in the box and still reaches the Inbox.
  const asked = "Ship the parser";
  const questioned = await dispatch(dashboard, daemon, asked);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  await sendMessage(dashboard, daemon, questioned, "Could the parser also handle comments?");
  await expect.poll(async () => (await intentRead(daemon, questioned)).proposal?.proposed).toBe(asked);
  const question = (await intentRead(daemon, questioned)).proposal!.reviewId;

  // Another session with Foreman's proposal of different wording, which is a card the operator decides.
  const current = "Write the release notes";
  const proposing = await dispatch(dashboard, daemon, current);
  const url = `/api/sessions/${encodeURIComponent(proposing)}`;
  // The objective is stored at dispatch, but its prompt revision resolves a moment later, and the
  // mismatch route refuses an unresolved intent. Wait for the resolved one before filing.
  let goal: SessionGoal | null = null;
  await expect.poll(async () => {
    goal = await api<SessionGoal>(daemon, `${url}/goal`);
    return resolvedSessionIntent(goal)?.objective ?? null;
  }).toBe(current);
  const filed = await dashboard.request.post(`${daemon.baseURL}${url}/intent/mismatch`, {
    headers: { "x-mission-operation-actor": "foreman" },
    data: {
      expectedIntent: resolvedSessionIntent(goal), trigger: "stale", proposedIntent: "Write the release notes and the upgrade guide",
      reason: "The deliverable changed.", gaps: ["The upgrade guide is missing."],
    },
  });
  expect(filed.status(), await filed.text()).toBe(201);
  const proposal = (await intentRead(daemon, proposing)).proposal!.reviewId;

  const inbox = await openInbox(dashboard);
  const items = inbox.getByRole("listbox", { name: "Inbox items" });
  const questionRow = items.getByRole("option", { name: QUESTION_CARD });
  const foremanRow = items.getByRole("option", { name: FOREMAN_CARD });
  await expect(questionRow).toHaveCount(1);
  await expect(foremanRow).toHaveCount(1);
  // The count on the Inbox's "To answer" tab is read from the page, so the drop is the operator's view of it.
  const toAnswer = inbox.getByRole("tab", { name: /^To answer/ });
  const counted = async () => Number((await toAnswer.locator(".inbox-split-count").textContent())?.trim());
  const before = await counted();
  expect(before, "both intent cards are counted").toBeGreaterThanOrEqual(2);

  // Make the second card what an older build left behind: its stored wording is the session's own.
  const rewritten = withDaemonDb(daemon, (db) => db.prepare(
    "UPDATE intent_proposals SET proposed = ?, alternatives = '[]' WHERE review_id = ?",
  ).run(` ${current}  `, proposal));
  expect(rewritten.changes).toBe(1);

  // Turning the flag on again runs the same sweep a restart does.
  await setFlag(dashboard, daemon, "editable-intent", false);
  await setFlag(dashboard, daemon, "editable-intent", true);

  const outcomeOf = (reviewId: string) => (withDaemonDb(daemon, (db) =>
    db.prepare("SELECT outcome FROM intent_proposals WHERE review_id = ?").get(reviewId)) as { outcome: string | null }).outcome;
  await expect.poll(() => outcomeOf(proposal), { message: "the no-op card should be withdrawn" }).toBe("superseded");
  expect(await reviewStatus(daemon, proposal)).not.toBe("pending");
  expect(outcomeOf(question), "the question is not withdrawn").toBeNull();
  expect(await reviewStatus(daemon, question)).toBe("pending");

  // The Inbox shows one intent card fewer: the question about the current wording.
  await expect(foremanRow).toHaveCount(0);
  await expect(questionRow).toHaveCount(1);
  await expect.poll(counted, { message: "the withdrawn card should leave the count" }).toBe(before - 1);
  await questionRow.click();
  await expect(inbox.getByRole("region", { name: "Selected item" })
    .getByText("No wording has changed. Open Advanced to edit the proposed intent.")).toBeVisible();

  // Nothing about the session's intent moved.
  expect((await intentRead(daemon, proposing)).goal).toMatchObject({ objective: current, objectiveVersion: 1 });
  expect((await intentRead(daemon, questioned)).goal).toMatchObject({ objective: asked, objectiveVersion: 1 });
});
