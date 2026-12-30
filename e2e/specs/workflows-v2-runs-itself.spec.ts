import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "../fixtures/test.ts";
import { allowV2, askForWork, bindV2, capturer, detailsOf, openInbox, openRun, tell } from "../fixtures/workflow-v2.ts";

/**
 * A V2 run keeps itself going, against the real daemon: a session that forgets to submit is
 * reminded once and then submitted for, a session whose turn failed is told to go on, and a run
 * whose judges can't be reached asks you, until they can.
 *
 * Every wait is shorter by the same factor, so two minutes take one second here and an hour of
 * retries takes half a minute. No model runs.
 */

test.use({ daemonEnv: { MISSION_WORKFLOWS_V2_TIME_SCALE: "0.008" } });
const capture = capturer("workflows-v2-runs-itself");

test("a session that forgets to submit is reminded once, and then Mission Control submits its work", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const session = await bindV2(daemon, "Forgetful session", {
    name: "Forgotten", stages: [[{ name: "Easy judge", marker: "E2E_PASS_VERDICT" }]],
  });
  // Nothing has changed yet, so nothing is submitted. The session's card says so.
  const card = page.getByText("There is nothing to review yet: no changed files, no evidence and no saved plan.").first();
  await expect(card).toBeVisible({ timeout: 45_000 });
  await capture(page, page, "nothing-yet");
  await tell(daemon, session, "Write work.txt. E2E_FORGETS_TO_SUBMIT");

  const run = await openRun(page, daemon, "Forgotten");
  await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 1.", { timeout: 60_000 });
  const happened = run.getByRole("region", { name: "What happened" });
  await expect(happened).toContainText("Round 1 started. Mission Control submitted the work.");
  await capture(page, page, "submitted");
  const details = await detailsOf(page, daemon);
  expect(details.rounds.map((round) => round.startedBy)).toEqual(["mission_control"]);
  expect(details.rounds[0]!.copies[0]!.files).toContain("work.txt");

  // The one reminder is in the session's own conversation, where the fake agent answers by repeating it.
  await run.getByRole("button", { name: "Forgetful session" }).click();
  await expect(page.getByText(/Mock reply to: \[Mission Control reminder/)).toHaveCount(1);
  await capture(page, page, "reminder");
});

test("a turn that fails is told to go on, and the run finishes", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  const session = await bindV2(daemon, "Failing session", {
    name: "Interrupted", stages: [[{ name: "Repair judge", marker: "E2E_PASS_WHEN_REPAIRED" }]],
  });
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  await askForWork(daemon, session, "E2E_FAILS_ON_FINDINGS");
  const run = await openRun(page, daemon, "Interrupted");
  await expect(run.getByRole("status")).toContainText("The session's last turn failed. It is told to go on.", { timeout: 60_000 });
  await capture(page, page, "failed-turn");
  await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 2.", { timeout: 60_000 });
  const happened = run.getByRole("region", { name: "What happened" });
  await expect(happened).toContainText("The session's turn failed: ");
  await expect(happened).toContainText("The session is told to go on after its failed turn.");
  await capture(page, page, "continued");
  const { messages } = await detailsOf(page, daemon);
  expect(messages.filter((message) => message.kind === "continue").map((message) => message.state)).toEqual(["sent"]);
});

test("when no judge can run you are asked, and the card closes by itself once one can", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await allowV2(daemon);
  const outage = join(daemon.recordDir, "provider-down");
  writeFileSync(outage, "");
  const session = await bindV2(daemon, "Waiting session", {
    name: "Outage", stages: [[{ name: "Far judge", marker: "E2E_DOWN_WHILE_TOLD" }]],
  });
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  await askForWork(daemon, session);
  const run = await openRun(page, daemon, "Outage");
  await expect(run.getByRole("status")).toContainText(/Far judge couldn't run: .*Provider configuration is missing/, { timeout: 60_000 });
  await capture(page, page, "retrying");

  await expect(run.getByRole("status")).toContainText("No judge could run.", { timeout: 90_000 });
  const inbox = await openInbox(page);
  await expect(inbox).toContainText("No judge could run");
  await expect(inbox).toContainText(/Far judge: It couldn't run: .*Provider configuration is missing/);
  await expect(inbox.getByText("Continue without review")).toBeVisible();
  await capture(page, page, "card");

  rmSync(outage);
  await expect(inbox.getByText("Continue without review")).toHaveCount(0, { timeout: 60_000 });
  if (await inbox.isVisible()) await page.keyboard.press("Escape");
  await expect(run.getByRole("status")).toHaveText("Every judge passed the work in round 1.", { timeout: 60_000 });
  await expect(run.getByRole("region", { name: "What happened" })).toContainText("A judge could run again, so the card was closed and the round goes on.");
  await capture(page, page, "back");
});
