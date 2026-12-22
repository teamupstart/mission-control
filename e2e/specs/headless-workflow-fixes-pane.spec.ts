import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { api, seedOwedRun, seedRoundLimitedRun, seedScopedCommandStop } from "../fixtures/round-limited-run.ts";
import { stand } from "../fixtures/inbox-pane-stand.ts";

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

test("one headless press runs the same scoped stage exception", async ({ dashboard: page, daemon }) => {
  const { runId } = await seedScopedCommandStop(page, daemon);
  const { ctl } = await stand(page, daemon);
  ctl.setShown(true);
  ctl.selectTab("needs-you");
  const pane = page.getByLabel("Mission Control inbox");
  const skip = pane.getByRole("button", { name: /^Skip .*build.* and rerun$/i });
  await expect(skip).toBeVisible();
  await skip.click();
  await expect(pane.getByRole("button", { name: "Dismiss" })).toContainText("Round 2 queued.");
  const read = () => api<import("../../src/shared/workflow.ts").WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
  await expect.poll(async () => (await read()).run.status).toBe("completed");
  const detail = await read();
  expect(detail.stageExceptions).toEqual([expect.objectContaining({ nodeId: "build", surface: "headless", grant: 0 })]);
  expect(detail.coverage?.counts).toMatchObject({ earned: 1, skipped: 1 });
  await shot(page, "stage-exception-receipt");
});
