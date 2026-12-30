import { expect, test } from "../fixtures/test.ts";
import { LOCAL_INSPECTOR_FLAG_ID } from "../fixtures/feature-flag-registry.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api } from "../fixtures/session-control.ts";
import { V2_FAST, allowV2, askForWork, bindV2, capturer, detailsOf, openInbox, openRun, setCommand } from "../fixtures/workflow-v2.ts";

/**
 * Commands and Local Inspector in a V2 run, against the real daemon and with real processes.
 *
 * A failing Command goes back to the session with what it printed, the session repairs its work
 * and hands it in again, and every member passes. And a Command that can't run asks once, in the
 * inbox, also after the daemon was killed. No model runs.
 */

test.use({ daemonEnv: V2_FAST });
const capture = capturer("workflows-v2-commands");

test("a failing Command goes back with its output, and tests, lint, Local Inspector and a judge pass the repair", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await allowV2(daemon);
  await setFeatureFlag(daemon.baseURL, LOCAL_INSPECTOR_FLAG_ID, true);
  await api(daemon, "/api/inspector/config", { enabled: true, localReview: true, runner: "claude" }, "PUT");
  await setCommand(daemon, "test", {
    defaultCommand: ["sh", "-c", "echo checking work.txt; cat work.txt; grep -q 'e2e repaired this' work.txt || { echo 'FAIL: it is not repaired'; exit 7; }"], maxRuns: 2,
  });
  await setCommand(daemon, "lint", { defaultCommand: ["sh", "-c", "echo no lint problems"], maxRuns: 2 });
  const session = await bindV2(daemon, "Commands session", {
    name: "Checked work",
    stages: [[{ slot: "test" }, { slot: "lint" }, { slot: "inspector" }], [{ name: "Repair judge", marker: "E2E_PASS_WHEN_REPAIRED" }]],
  });
  await askForWork(daemon, session);
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const run = await openRun(page, daemon, "Checked work");
  await expect(run.getByRole("status")).toHaveText("Every check passed in round 2.", { timeout: 90_000 });

  const details = await detailsOf(page, daemon);
  const said = [...details.rounds].reverse().map(({ results }) => results.map(({ name, outcome, exitCode }) => [name, outcome, exitCode]));
  expect(said).toEqual([
    [["Test Command", "failed", 7], ["Lint Command", "passed", 0], ["Local Inspector", "failed", null]],
    [["Test Command", "passed", 0], ["Lint Command", "passed", 0], ["Local Inspector", "passed", null], ["Repair judge", "passed", null]],
  ]);
  expect(details.result).toBe("passed");
  // What the session was sent, in one message.
  const [findings] = details.messages.filter((message) => message.round === 1);
  for (const part of ["exited 7", "FAIL: it is not repaired", "The file is only a first try", "work.txt:1"]) expect(findings!.text).toContain(part);

  // What a person reads: the command line, its exit code and time, and its output when asked for.
  const command = run.getByRole("region", { name: "Commands" }).getByRole("listitem", { name: "Test Command" });
  await expect(command).toContainText("Passed");
  await expect(command).toContainText("echo checking work.txt");
  await expect(command).toContainText(/Exit code 0 · (Under a second|\d+s)/);
  const output = page.getByRole("region", { name: "Output of Test Command" });
  await expect(output).toHaveCount(0);
  await command.getByRole("button", { name: "Show output of Test Command" }).click();
  await expect(output).toContainText("e2e repaired this after round 1");
  await capture(page, page, "passed");
  await command.getByRole("button", { name: "Hide output of Test Command" }).click();
  await expect(output).toHaveCount(0);
});

test("while a failed Command is open, the page shows its exit code and the end of its output", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await allowV2(daemon);
  await setCommand(daemon, "test", { defaultCommand: ["sh", "-c", "echo 41 tests passed; echo 'FAIL: greets people'; exit 3"] });
  // With preview delivery the findings stay on the page until somebody passes them on.
  const session = await bindV2(daemon, "Failing session", { name: "Failing work", deliveryMode: "preview", stages: [[{ slot: "test" }]] });
  await askForWork(daemon, session);
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const run = await openRun(page, daemon, "Failing work");
  const findings = run.getByRole("region", { name: "Open findings" });
  await expect(findings).toContainText("exited 3", { timeout: 60_000 });
  await expect(findings.getByRole("region", { name: "What Test Command printed last" })).toHaveText(/41 tests passed\s+FAIL: greets people/);
  await expect(run.getByRole("region", { name: "Commands" }).getByRole("listitem", { name: "Test Command" })).toContainText(/Failed.*Exit code 3/);
  await expect(run.getByRole("region", { name: "Message for the session" })).toContainText("FAIL: greets people");
  await findings.scrollIntoViewIfNeeded();
  await capture(page, findings, "failed-finding");
});

test("a Command that can't run on Block asks once, also after a restart, and Try again and Skip do what they say", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await allowV2(daemon);
  const missing = { defaultCommand: ["no-such-tool-e2e"], onUnavailable: "block" } as const;
  await setCommand(daemon, "test", { ...missing, defaultCommand: [...missing.defaultCommand] });
  const session = await bindV2(daemon, "Blocked session", {
    name: "Blocked work", stages: [[{ slot: "test" }], [{ name: "Easy judge", marker: "E2E_PASS_VERDICT" }]],
  });
  await askForWork(daemon, session);
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const run = await openRun(page, daemon, "Blocked work");
  const asks = /can't run\. Answer the card in the inbox\./;
  await expect(run.getByRole("status")).toHaveText(asks, { timeout: 60_000 });
  await expect(run.getByRole("region", { name: "Commands" })).toContainText("Asking you");

  let inbox = await openInbox(page);
  await expectContentClearsBorder(inbox);
  await expect(inbox).toContainText("no-such-tool-e2e");
  await expect(inbox.getByRole("radio")).toHaveCount(3);
  await capture(page, inbox, "card");
  await page.keyboard.press("Escape");
  await expect(inbox).toBeHidden();
  await daemon.crash();
  await daemon.restart();
  await page.reload();

  const answer = async (choice: RegExp): Promise<void> => {
    inbox = await openInbox(page);
    await expect(inbox.getByRole("radio")).toHaveCount(3);
    await inbox.getByRole("radio", { name: choice }).check();
    await inbox.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(inbox).toBeHidden();
  };
  // Nothing was fixed yet, so it asks again.
  const before = (await detailsOf(page, daemon)).card!.reviewId;
  await answer(/Try again/);
  await expect.poll(async () => (await detailsOf(page, daemon)).card?.reviewId ?? before, { timeout: 30_000 }).not.toBe(before);
  await answer(/Skip/);
  await expect(run.getByRole("status")).toHaveText("Passed with notes after round 1.", { timeout: 60_000 });
  await expect(run.getByRole("region", { name: "Notes" })).toContainText("You skipped it for this run.");

  // With a Command that is there, the next review runs it.
  await setCommand(daemon, "test", { defaultCommand: ["sh", "-c", "echo all good"] });
  await run.getByRole("button", { name: "Review again" }).click();
  await expect(run.getByRole("status")).toHaveText("Every check passed in round 1.", { timeout: 60_000 });
});
