import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api } from "../fixtures/session-control.ts";
import { V2_FAST, allowV2, askForWork, bindV2, capturer, detailsOf, openInbox, openRun, type V2Workflow } from "../fixtures/workflow-v2.ts";
import type { Session } from "../../src/shared/types.ts";

/**
 * The two cards a V2 run opens when it can't go on without you, with every choice each offers.
 *
 * One session per card. Its judge never passes the work, so each run ends at the card again, and
 * Review again starts the next one. In between, the daemon is killed and restarted while a card is
 * open, and at the end the session is ended while a card is open: the card is still there both
 * times, and its answer still works.
 */

test.use({ daemonEnv: V2_FAST });
const capture = capturer("workflows-v2-cards");

const CARDS = [
  {
    title: "Repair rounds used up", workflow: "Round limit", last: "Accept the work as it is", ends: "Accepted by you after round 2.", note: "One finding is still open.",
    limits: { maxRepairRounds: 1, judgeRepairPolicy: { maxRounds: 40, exhaustion: "pause" } },
  },
  {
    title: "A judge reached its limit", workflow: "Judge limit", last: "Switch it off", ends: "Passed with notes after round 2.", note: "Never satisfied: You switched it off after it reached its limit.",
    limits: { maxRepairRounds: 40, judgeRepairPolicy: { maxRounds: 1, exhaustion: "pause" } },
  },
] satisfies Array<{ title: string; workflow: string; last: string; ends: string; note: string; limits: Partial<V2Workflow> }>;

/** Pick one of the card's choices, with a note when the card takes one, and send it. */
async function answer(page: Page, daemon: DaemonHandle, title: string, choice: string, note?: string): Promise<void> {
  const inbox = await openInbox(page);
  await expect(inbox).toContainText(title);
  await inbox.getByRole("radio", { name: choice }).check();
  if (note) await inbox.getByPlaceholder(/note for the agent|add context/i).fill(note);
  await inbox.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(inbox).toBeHidden();
}

async function reachCard(run: Locator, title: string): Promise<void> {
  await expect(run.getByRole("status")).toHaveText(`${title}. Answer the card in the inbox.`, { timeout: 90_000 });
}

/** Stop is offered on every card, so it is also how each run but the last one ends here. */
async function reviewAgain(run: Locator, title: string): Promise<void> {
  await expect(run.getByRole("status")).toHaveText("The run was stopped. You stopped it.");
  await run.getByRole("button", { name: "Review again" }).click();
  await reachCard(run, title);
}

const live = async (daemon: DaemonHandle, session: Session): Promise<boolean> =>
  (await api(daemon, "/api/sessions") as Session[]).some((item) => item.id === session.id && item.state !== "exited");

for (const card of CARDS) {
  test(`${card.title}: every choice does what it says, across a restart and the session's end`, async ({ dashboard: page, daemon }) => {
    test.setTimeout(300_000);
    await allowV2(daemon);
    const session = await bindV2(daemon, "Card session", {
      name: card.workflow, ...card.limits,
      stages: [[{ name: "Never satisfied", marker: "E2E_FAIL_VERDICT" }, { name: "Easy judge", marker: "E2E_PASS_VERDICT" }]],
    });
    await askForWork(daemon, session);
    await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
    const run = await openRun(page, daemon, card.workflow);
    await reachCard(run, card.title);

    // The card, and that it is there again after the daemon was killed under it.
    let inbox = await openInbox(page);
    await expectContentClearsBorder(inbox);
    await expect(inbox).toContainText("E2E requested change");
    await expect(inbox.getByRole("radio")).toHaveCount(4);
    await capture(page, inbox, `${card.workflow}-card`);
    await page.keyboard.press("Escape");
    await expect(inbox).toBeHidden();
    await daemon.crash();
    await daemon.restart();
    await page.reload();
    inbox = await openInbox(page);
    await expect(inbox).toContainText(card.title);
    await expect(inbox.getByRole("radio")).toHaveCount(4);

    // Five more rounds, with a note that goes to the session above the findings.
    await answer(page, daemon, card.title, "Give it 5 more rounds", "Leave the tests alone.");
    await expect(run.getByRole("status")).not.toContainText("Answer the card", { timeout: 30_000 });
    await reachCard(run, card.title);
    const details = await detailsOf(page, daemon);
    expect(details.summary.round).toBe(7);
    expect(details.messages.filter((message) => message.text.includes("From the operator:\nLeave the tests alone.")).map((message) => message.round)).toEqual([2]);

    // Stop the run.
    await answer(page, daemon, card.title, "Stop the run");
    await reviewAgain(run, card.title);

    // Fifteen more.
    await answer(page, daemon, card.title, "Give it 15 more rounds");
    await expect.poll(async () => (await detailsOf(page, daemon)).summary.round, { timeout: 60_000 }).toBeGreaterThan(2);
    await run.getByRole("button", { name: "Stop", exact: true }).click();
    await page.getByRole("dialog", { name: "Stop this run?" }).getByRole("button", { name: "Stop the run" }).click();
    await reviewAgain(run, card.title);

    // The last choice, after the session's process ended by itself. Its task is still open.
    await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/send`, { text: "E2E_EXIT_SDK_PROCESS", submit: true, origin: "human" });
    await expect.poll(() => live(daemon, session), { timeout: 60_000 }).toBe(false);
    await capture(page, page, `${card.workflow}-asking`);
    await answer(page, daemon, card.title, card.last);
    await expect(run.getByRole("status")).toHaveText(card.ends);
    await expect(run.getByRole("region", { name: "Notes" })).toContainText(card.note);
    await capture(page, page, `${card.workflow}-ended`);
  });
}
