import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test, waitForSeededFlags } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { api, seedOwedRun, seedRoundLimitedRun, seedScopedCommandStop } from "../fixtures/round-limited-run.ts";
import { HomeDispatchInboxSchema, SCOPED_STAGE_FIX_CONTRACT } from "../../src/shared/home-dispatch.ts";
import { stageExceptionOffer } from "../../src/shared/workflow-stage-exceptions.ts";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { stand, token } from "../fixtures/inbox-pane-stand.ts";

/**
 * What is at stake: a person running Claude Code in a terminal, with Mission Control's inbox pane
 * beside the chat and no desktop app open, must be able to see why a workflow run is blocked, pick
 * a fix, choose how many repair rounds to grant, and run it from the keyboard.
 *
 * The pane is drawn by Claude Code, which a browser cannot drive. So this spec stands the pane's
 * real view (`inboxNodes`) and real drawing (`drawInbox`) up as DOM and drives it as the person
 * does: reads the text, focuses buttons and presses them. Everything behind it is real: the built
 * daemon, its `/dispatch/*` routes including `POST /dispatch/workflow-fixes`, a workflow run driven
 * into its repair limit through the dashboard, and the mod's own controller and client. The page
 * only stands in for the terminal's paint. No model is called.
 */

const shot = async (page: Page, name: string): Promise<void> => {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const dir = artifactsDir("headless-workflow-fixes-pane");
  mkdirSync(dir, { recursive: true });
  await page.getByLabel("Mission Control inbox").screenshot({ path: join(dir, `${name}.png`) });
};

const budgetOf = async (daemon: DaemonHandle, runId: string): Promise<number> =>
  (await api<{ run: { maxRepairRounds: number } }>(daemon, `/api/workflow-runs/${runId}`)).run.maxRepairRounds;

async function openBlocked(page: Page, daemon: DaemonHandle) {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");
  const seeded = await seedRoundLimitedRun(page, daemon);
  const { ctl, render, holdPolls } = await stand(page, daemon);
  ctl.setShown(true);
  ctl.selectTab("needs-you");
  const pane = page.getByLabel("Mission Control inbox");
  await expect(pane.getByText("no repairs left")).toBeVisible({ timeout: 30_000 });
  return { ...seeded, ctl, render, pane, holdPolls };
}

test("a blocked run's fixes are read, counted, confirmed and run from the keyboard, and the card is read again afterwards", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  const { runId, pane } = await openBlocked(page, daemon);
  const before = await budgetOf(daemon, runId);

  // The dashboard's grant is first, with its explanation readable before it is run; the budget is spent, so the card asks for attention.
  await expect(pane.getByText(/^Fix\s+Grant \d+ more rounds/)).toBeVisible();
  await expect(pane.getByText(/Rounds to add: \d+/)).toBeVisible();
  await expect(pane.getByText(/R\d+\/\d+ · no repairs left/)).toBeVisible();
  const run = pane.getByRole("button", { name: /^Grant \d+ rounds?$/ });
  await expect(run).toHaveAttribute("data-hotkey", "");
  await shot(page, "01-blocked-with-the-grant-first");

  // The count: down to 1 and no lower, then up to 3.
  const fewer = pane.getByRole("button", { name: "Fewer rounds" });
  const more = pane.getByRole("button", { name: "More rounds" });
  for (let i = 0; i < 8; i++) await fewer.click();
  await expect(pane.getByText(/Rounds to add: 1\b/)).toBeVisible();
  await more.click();
  await more.click();
  await expect(pane.getByText(/Rounds to add: 3\b/)).toBeVisible();

  // Enter on the focused button asks first: nothing is granted, and backing out sends nothing.
  await pane.getByRole("button", { name: "Grant 3 rounds" }).focus();
  await page.keyboard.press("Enter");
  await expect(pane.getByRole("button", { name: "Grant the rounds" })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Cancel" })).toBeVisible();
  await shot(page, "02-confirmation");
  await pane.getByRole("button", { name: "Cancel" }).click();
  await expect(pane.getByRole("button", { name: "Grant the rounds" })).toHaveCount(0);
  expect(await budgetOf(daemon, runId)).toBe(before);

  // Confirm: the run's limit rises by exactly the count chosen, and the fixes go with the block.
  await pane.getByRole("button", { name: "Grant 3 rounds" }).click();
  await pane.getByRole("button", { name: "Grant the rounds" }).click();
  await expect.poll(() => budgetOf(daemon, runId), { timeout: 20_000 }).toBe(before + 3);
  const notice = pane.getByRole("button", { name: "Dismiss" });
  await expect(notice).toContainText('Added 3 rounds to "Hold a Session for the Workflow Fixes Spec"');
  // The card is read again: the grant is gone and the newly available repair round can be started
  // from the pane without uploading images.
  await expect(pane.getByText(/Rounds to add/)).toHaveCount(0);
  await expect(pane.getByRole("button", { name: /^Grant \d+ rounds?$/ })).toHaveCount(0);
  await expect(pane.getByText("no repairs left")).toHaveCount(0);
  await expect(pane.getByRole("button", { name: /^Start repair round \d+ without image uploads$/ })).toBeVisible();
  await shot(page, "03-granted-active-again");

  // The result is a status notice: a click closes it.
  await notice.click();
  await expect(pane.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
});

test("running an old offer after the run was fixed elsewhere says it moved on, grants nothing, and refreshes the card", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  const { runId, pane, holdPolls } = await openBlocked(page, daemon);
  const before = await budgetOf(daemon, runId);

  // Fixed on the dashboard first, while the pane still shows the offer it read.
  // The pane reads nothing in between, so the fix handler is what finds out and refreshes the card.
  holdPolls();
  await api(daemon, `/api/workflow-runs/${runId}/grant-rounds`, { requestId: "e2e-elsewhere-grant", rounds: 2 });
  expect(await budgetOf(daemon, runId)).toBe(before + 2);

  await pane.getByRole("button", { name: /^Grant \d+ rounds?$/ }).click();
  await pane.getByRole("button", { name: "Grant the rounds" }).click();

  const notice = pane.getByRole("button", { name: "Dismiss" });
  await expect(notice).toContainText("This run already moved on, so nothing was granted.");
  expect(await budgetOf(daemon, runId), "the pane's grant added nothing").toBe(before + 2);
  // The card is read again: the stale grant is no longer offered.
  await expect(pane.getByText(/Rounds to add/)).toHaveCount(0);
  await expect(pane.getByRole("button", { name: /^Grant \d+ rounds?$/ })).toHaveCount(0);
  await shot(page, "04-moved-on");

  // The keyboard reaches Dismiss too.
  await notice.focus();
  await page.keyboard.press("Enter");
  await expect(pane.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
});

test("an owed review lists its moves and Cancel and open PR detaches and hands off in one press", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");
  const { runId } = await seedOwedRun(page, daemon);
  const path = `/api/workflow-runs/${runId}`;
  const detail = () => api<{
    binding: { sessionCwd: string; state: string };
    summary: { attention?: { need: string }; publishable?: boolean; status: string };
    events: { kind: string; payload: unknown }[];
  }>(daemon, path);
  writeFileSync(join((await detail()).binding.sessionCwd, "ready-to-publish.txt"), "review changes");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-inbox-cards", enabled: true }, "PUT");
  await expect.poll(async () => (await detail()).summary.publishable, { timeout: 45_000 }).toBe(true);
  expect((await detail()).summary.attention?.need).toBe("owed");
  const { ctl } = await stand(page, daemon);
  ctl.setShown(true);
  ctl.selectTab("needs-you");
  const pane = page.getByLabel("Mission Control inbox");
  await expect(pane.getByText(/waiting for resubmission/)).toBeVisible();
  await expect(pane.getByRole("button", { name: "Hold a Session for the Workflow Fixes Spec, needs you" })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Continue" })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Tell it to push" })).toBeVisible();
  const cancel = pane.getByRole("button", { name: "Cancel and open PR" });
  await expect(pane.getByText(/Cancel and open PR/)).toHaveCount(1);
  await cancel.focus();
  await shot(page, "05-owed");
  await page.keyboard.press("Enter");
  await expect(pane.getByRole("button", { name: "Dismiss" })).toContainText("Cancel and open PR done");
  await expect(cancel).toHaveCount(0);
  await expect(pane.getByText(/waiting for resubmission/)).toHaveCount(0);
  const after = await detail();
  expect(after.summary.status).toBe("cancelled");
  expect(after.binding.state).toBe("archived");
  expect(after.events.filter(e => e.kind === "recovery_move" || e.kind === "headless_fix_run")).toEqual([
    expect.objectContaining({ kind: "recovery_move", payload: expect.objectContaining({
      actor: "operator", surface: "headless", move: "cancel-and-publish",
    }) }),
  ]);
  expect(withDaemonDb(daemon, db => db.prepare("SELECT outcome FROM workflow_publish_handoffs WHERE run_id = ?").get(runId)))
    .toMatchObject({ outcome: "queued" });
  await shot(page, "06-detached");
});

test("the upgraded daemon discloses and accepts one scoped fix, then replays it after restart with the preview off", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`
    DROP TABLE workflow_stage_exceptions;
    ALTER TABLE workflow_node_attempts DROP COLUMN failure_kind;
    PRAGMA user_version = 182;
  `));
  await daemon.restart();
  await page.reload();
  await expect(page.getByRole("button", { name: /Keep awake/ })).toContainText("live");
  await waitForSeededFlags(page);
  const { runId } = await seedScopedCommandStop(page, daemon);
  const sessionId = "phase-three-pane";
  const { ctl } = await stand(page, daemon, sessionId);
  ctl.setShown(true);
  ctl.selectTab("needs-you");
  const pane = page.getByLabel("Mission Control inbox");
  const skip = pane.getByRole("button", { name: /^Skip .*build.* and rerun$/i });
  await expect(skip).toBeVisible();
  await expect(pane).toContainText("0 of 2 stages complete");
  await expect(pane).toContainText("No verdict");
  await expect(pane).toContainText("Command timed out");
  await expect(pane).toContainText("Starts round 2 with the current budget");
  await expect(pane).toContainText("for the rest of this run");
  await shot(page, "stage-exception-offer");

  const read = () => api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
  const headers = { "content-type": "application/json", "x-harness-token": token(daemon), "x-harness-surface": "mod" };
  const readInbox = async (contract = "") => HomeDispatchInboxSchema.parse(await (await fetch(
    `${daemon.baseURL}/dispatch/inbox?session=${sessionId}&fixContract=${contract}`, { headers },
  )).json());
  const old = (await readInbox()).items.find(item => item.run?.runId === runId)!;
  expect(old.run?.fixes?.find(fix => fix.id === "skip-stage:build")).toMatchObject({
    runnable: false, reason: "Update the session client to choose this scoped workflow fix.",
  });
  const oldPage = await page.context().newPage();
  const oldPane = oldPage.getByLabel("Mission Control inbox");
  const { ctl: oldClient } = await stand(oldPage, daemon, "phase-three-pane-without-contract", { fixContract: null });
  oldClient.setShown(true);
  oldClient.selectTab("needs-you");
  await expect(oldPane.getByText("Skip Command · build and rerun", { exact: true })).toBeVisible();
  await expect(oldPane.getByText(/Update the session client to choose/)).toBeVisible();
  await expect(oldPane.getByRole("button", { name: /^Skip .*build.* and rerun$/i })).toHaveCount(0);
  await shot(oldPage, "stage-exception-read-only");
  await oldPage.close();
  const current = (await readInbox(SCOPED_STAGE_FIX_CONTRACT)).items.find(item => item.run?.runId === runId)!;
  const offered = current.run!.fixes!.find(fix => fix.id === "skip-stage:build")!;
  expect(current.run?.stageLedger?.progress).toEqual(old.run?.stageLedger?.progress);
  const post = (contract?: string) => fetch(`${daemon.baseURL}/dispatch/workflow-fixes`, {
    method: "POST", headers, body: JSON.stringify({
      sessionId, cwd: daemon.repo, taskId: current.taskId, runId, fixId: offered.id, requestId: offered.requestId, contract,
    }),
  });
  expect(await (await post()).json()).toMatchObject({ code: "client_update_required" });

  await skip.focus();
  await page.keyboard.press("Enter");
  const receipt = pane.getByRole("button", { name: "Dismiss" });
  await expect(receipt).toHaveCount(1);
  await expect(receipt).toContainText("Round 2 queued.");
  await shot(page, "stage-exception-receipt");
  ctl.setShown(false);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-inbox-stage-ledger", enabled: false }, "PUT");
  await expect.poll(async () => (await read()).run.status).toBe("completed");
  await daemon.shutdown();
  await daemon.restart();

  // Registration is process-local. The new daemon must authenticate the caller again.
  const registered = await fetch(`${daemon.baseURL}/dispatch/sessions`, {
    method: "POST", headers, body: JSON.stringify({
      sessionId, harness: "claude", cwd: daemon.repo, clientVersion: "1.0.0", source: "resume",
      entrypoint: "cli", interactive: true, beforeFirstPrompt: false, launcherDisabled: false,
    }),
  });
  expect(registered.ok, await registered.text()).toBe(true);
  const beforeReplay = await readInbox(SCOPED_STAGE_FIX_CONTRACT);
  const replay = await post(SCOPED_STAGE_FIX_CONTRACT);
  expect(replay.ok, await replay.clone().text()).toBe(true);
  expect(await replay.json()).toMatchObject({ idempotent: true, receipt: expect.stringContaining("skipped for the remaining rounds") });
  const detail = await read();
  expect(detail.stageExceptions).toEqual([expect.objectContaining({ nodeId: "build", surface: "headless", grant: 0 })]);
  expect(detail.submissions.map(submission => submission.round)).toEqual([1, 2]);
  expect(detail.coverage?.counts).toMatchObject({ earned: 1, skipped: 1 });
  const afterReplay = await readInbox(SCOPED_STAGE_FIX_CONTRACT);
  expect(afterReplay.counts).toEqual(beforeReplay.counts);
  expect(afterReplay.needsYou).toEqual(beforeReplay.needsYou);
  const taskRows = afterReplay.items.filter(item => item.taskId === current.taskId);
  expect(taskRows).toHaveLength(1);
  expect(taskRows[0]?.run).toMatchObject({
    coverageNotice: expect.stringContaining("Completed with reduced coverage"),
    coverageCounts: { earned: 1, carried: 0, failed: 0, skipped: 1, unrun: 0 },
  });
  expect(taskRows[0]?.run?.stageLedger).toBeUndefined();
});

test("the registered pane shows the exact scoped stale refusal and refreshes without a receipt", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  const { runId } = await seedScopedCommandStop(page, daemon);
  const { ctl, holdPolls } = await stand(page, daemon, "phase-three-stale-pane");
  ctl.setShown(true);
  ctl.selectTab("needs-you");
  const pane = page.getByLabel("Mission Control inbox");
  const skip = pane.getByRole("button", { name: /^Skip .*build.* and rerun$/i });
  await expect(skip).toBeVisible();
  await expect(pane).toContainText("0 of 2 stages complete");
  holdPolls();

  // Invalidate the offer on the daemon while the registered client still displays it.
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-inbox-stage-ledger", enabled: false }, "PUT");
  await expect(skip).toBeVisible();
  await skip.press("Enter");

  const reason = "This run has moved on since the fix was offered, so it was not run. Read the inbox again to see what it offers now.";
  const notice = pane.getByRole("button", { name: "Dismiss" });
  await expect(notice).toHaveText(`${reason} Dismiss`);
  expect(ctl.snapshot().notice).toMatchObject({ tone: "error", text: reason });
  await expect(skip).toHaveCount(0);
  await expect(pane.getByText("0 of 2 stages complete")).toHaveCount(0);
  await expect(pane.getByRole("button", { name: "Retry the failed call" })).toBeVisible();
  await expect(pane.getByText(/Round 2 (queued|started)/)).toHaveCount(0);
  const detail = await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
  expect(detail.stageExceptions ?? []).toEqual([]);
  expect(detail.submissions.map(submission => submission.round)).toEqual([1]);
  await shot(page, "stage-exception-stale-pane");
});

test.describe("interrupted stage exception", () => {
  test.use({ daemonEnv: { MC_E2E_GIT_REVIEW_SNAPSHOT_HOLD: "1" } });

  test("startup drains the accepted reservation with the stage ledger preview off", async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    const { runId } = await seedScopedCommandStop(page, daemon, { requireGrant: true, previousExclusion: true });
    const path = `/api/workflow-runs/${runId}`;
    const read = () => api<WorkflowRunDetail>(daemon, path);
    const original = await read();
    const offer = stageExceptionOffer(original)!;
    expect(offer?.parameters).toMatchObject({ expectedRound: 3, grant: 1, expectedDisabledNodeIds: ["lint"] });
    const preview = (enabled: boolean) => api(daemon, "/api/feature-flags",
      { kind: "flag", id: "workflow-inbox-stage-ledger", enabled }, "PUT");
    const refuseWhileOff = (requestId: string) => fetch(`${daemon.baseURL}${path}/skip-stage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...offer.parameters, requestId }),
    });

    // The same eligible stop cannot reserve a new round while the preview is disabled.
    await preview(false);
    expect((await refuseWhileOff(offer.parameters.requestId)).status).toBe(409);
    expect(await read()).toMatchObject({
      stageExceptions: [], submissions: [{ round: 2 }], run: { disabledNodeIds: ["lint"], maxRepairRounds: 1 },
    });
    await preview(true);

    // Hold only the post-acceptance capture, so the real route commits the scoped reservation.
    const hold = join(daemon.home, "git-review-snapshot-hold");
    writeFileSync(hold, "");
    const accepted = await api<{ receipt: string }>(daemon, `${path}/skip-stage`, offer.parameters);
    expect(accepted.receipt).toBe("Round 3 queued. Command · build skipped for the remaining rounds of this run.");
    await expect.poll(() => existsSync(join(daemon.home, "git-review-snapshot-held"))).toBe(true);
    await preview(false);
    const beforeCrash = await read();
    expect(beforeCrash.run).toMatchObject({ status: "capturing", disabledNodeIds: ["lint", "build"], maxRepairRounds: 2 });
    expect(beforeCrash.submissions).toEqual([expect.objectContaining({ round: 2 }), expect.objectContaining({ round: 3, status: "capturing" })]);
    const reservation = beforeCrash.stageExceptions![0]!;
    expect(reservation).toMatchObject({ requestId: offer.parameters.requestId, round: 3, grant: 1, excludedNodeIds: ["lint"] });

    await daemon.crash();
    rmSync(hold);
    await daemon.restart();
    // Recovery is automatic. Poll the persisted run before making any replay request.
    await expect(async () => {
      const detail = await read();
      const attempts = detail.attempts.filter(attempt => attempt.submissionId === reservation.submissionId)
        .map(({ nodeId, state, error }) => ({ nodeId, state, error }));
      const events = detail.events.map(event => event.kind).slice(-12);
      expect(detail.run.status, JSON.stringify({ phase: detail.run.currentPhase, attempts, events })).toBe("completed");
    }).toPass({ timeout: 75_000 });
    expect((await refuseWhileOff("new-exception-after-restart")).status).toBe(409);
    const recovered = await read();
    expect(recovered.run).toMatchObject({ disabledNodeIds: ["lint", "build"], maxRepairRounds: 2 });
    expect(recovered.stageExceptions).toEqual([reservation]);
    expect(recovered.submissions).toEqual([
      expect.objectContaining({ id: original.submissions[0]!.id, round: 2 }),
      expect.objectContaining({ id: reservation.submissionId, round: 3, status: "completed" }),
    ]);
    expect(recovered.coverage).toMatchObject({ counts: { earned: 1, skipped: 2 },
      omitted: [{ nodeId: "build", failedRound: 2 }, { nodeId: "lint" }] });
    expect(recovered.events.filter(event => event.kind === "capture_resumed")).toEqual([
      expect.objectContaining({ payload: { submissionId: reservation.submissionId } }),
    ]);
    expect(recovered.events.filter(event => event.kind === "stage_exception_coverage")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ coverage: recovered.coverage }) }),
    ]);
    expect(recovered.events.filter(event => event.kind === "repair_rounds_granted")).toHaveLength(1);
  });
});
