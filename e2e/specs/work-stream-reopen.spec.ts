import { expect, test } from "../fixtures/test.ts";
import {
  createTask,
  createWorkStream,
  enableWorkStreams,
  expectButtonsClearEachOther,
  setLayout,
  setSkin,
  shootEvidenceSkins,
} from "../fixtures/work-streams.ts";

async function archiveByCancellingBacklog(baseURL: string, streamId: string): Promise<void> {
  const detailRes = await fetch(`${baseURL}/api/work-streams/${streamId}`);
  const detail = (await detailRes.json()) as { completion: { revision: string } };
  const compRes = await fetch(`${baseURL}/api/work-streams/${streamId}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revision: detail.completion.revision, backlog: "cancel" }),
  });
  expect(compRes.ok).toBe(true);
}

test("Auto-reopen notice appears live with left accent, non-overlapping buttons, Filter action, text selection preservation, body click-to-dismiss, and keyboard Dismiss", async ({
  dashboard: page,
  daemon,
}) => {
  await enableWorkStreams(daemon.baseURL);
  await setLayout(daemon.baseURL, "board");
  await setSkin(daemon.baseURL, "orca-dark");

  const billing = await createWorkStream(daemon.baseURL, "Billing Migration", "#19b3b8");
  const task1 = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Replay failed webhooks",
    intent: "Replay failed webhooks",
    workStreamId: billing.id,
    backlog: true,
  });
  await archiveByCancellingBacklog(daemon.baseURL, billing.id);

  const search = await createWorkStream(daemon.baseURL, "Search Indexing", "#7b7ef0");
  const task2 = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Rebuild shard manifest",
    intent: "Rebuild shard manifest",
    workStreamId: search.id,
    backlog: true,
  });
  await archiveByCancellingBacklog(daemon.baseURL, search.id);

  const ledger = await createWorkStream(daemon.baseURL, "Ledger Sync", "#cc66e0");
  const task3 = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Verify journal totals",
    intent: "Verify journal totals",
    workStreamId: ledger.id,
    backlog: true,
  });
  await archiveByCancellingBacklog(daemon.baseURL, ledger.id);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
  // Ensure the SSE snapshot has settled before triggering live auto-reopen transitions.
  await expect(page.getByRole("navigation", { name: "Work streams switcher" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Keep awake/ })).toContainText("live");

  // 1) Rescheduling task1 triggers live reopen notice -> verify spacing, text selection drag does NOT dismiss, then body click DOES dismiss.
  const reschedule1 = await fetch(`${daemon.baseURL}/api/tasks/${task1.id}/reschedule`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(reschedule1.ok).toBe(true);

  const billingTitle = page.getByText("Billing Migration reopened", { exact: true });
  const billingFilter = page.getByRole("button", { name: "Filter to Billing Migration" });
  const billingDismiss = page.getByRole("button", { name: "Dismiss" });
  await expect(billingTitle).toBeVisible();
  await expectButtonsClearEachOther(billingFilter, billingDismiss);
  const filterBox = await billingFilter.boundingBox();
  const dismissBox = await billingDismiss.boundingBox();
  expect(dismissBox!.y).toBeLessThan(filterBox!.y);
  expect(dismissBox!.x).toBeGreaterThan(filterBox!.x);
  await shootEvidenceSkins(page, "19-reopen-notice");

  // Compact width spacing check (View 19 & View 20 operator requirement).
  await page.setViewportSize({ width: 480, height: 800 });
  await expectButtonsClearEachOther(billingFilter, billingDismiss);
  await shootEvidenceSkins(page, "19-reopen-notice-compact");
  await page.setViewportSize({ width: 1280, height: 800 });

  // Dragging across body text selects text without dismissing the status notice.
  const bodyEl = page.locator(".sn-card-body").first();
  const bodyBox = await bodyEl.boundingBox();
  expect(bodyBox).not.toBeNull();
  await page.mouse.move(bodyBox!.x + 8, bodyBox!.y + 6);
  await page.mouse.down();
  await page.mouse.move(bodyBox!.x + 120, bodyBox!.y + 6, { steps: 6 });
  await page.mouse.up();
  await expect(billingTitle).toBeVisible();

  // Clicking plain notice body (without drag) dismisses the status notice.
  await page.mouse.click(bodyBox!.x + 10, bodyBox!.y + 6);
  await expect(billingTitle).toHaveCount(0);

  // 2) Keyboard-accessible Dismiss (Tab/focus + Enter) dismisses the notice.
  const reschedule2 = await fetch(`${daemon.baseURL}/api/tasks/${task2.id}/reschedule`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(reschedule2.ok).toBe(true);
  const searchTitle = page.getByText("Search Indexing reopened", { exact: true });
  await expect(searchTitle).toBeVisible();
  const searchDismiss = page.getByRole("button", { name: "Dismiss" });
  await searchDismiss.focus();
  await page.keyboard.press("Enter");
  await expect(searchTitle).toHaveCount(0);

  // 3) Clicking Filter to <Stream> filters Fleet to that stream and dismisses the notice.
  const reschedule3 = await fetch(`${daemon.baseURL}/api/tasks/${task3.id}/reschedule`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(reschedule3.ok).toBe(true);
  const ledgerTitle = page.getByText("Ledger Sync reopened", { exact: true });
  await expect(ledgerTitle).toBeVisible();
  await page.getByRole("button", { name: "Filter to Ledger Sync" }).click();
  await expect(page).toHaveURL(new RegExp(`stream=${ledger.id}`));
  await expect(ledgerTitle).toHaveCount(0);
});
