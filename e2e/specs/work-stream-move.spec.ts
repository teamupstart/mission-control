import { expect, test } from "../fixtures/test.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import {
  createTask,
  createWorkStream,
  enableWorkStreams,
  setLayout,
  setSkin,
  shootEvidenceSkins,
} from "../fixtures/work-streams.ts";

test("Move picker from Session detail overflow menu, Board card context menu, Backlog selection bar, and Bulk edit", async ({
  dashboard: page,
  daemon,
}) => {
  await enableWorkStreams(daemon.baseURL);
  await setLayout(daemon.baseURL, "board");
  await setSkin(daemon.baseURL, "orca-dark");

  const payments = await createWorkStream(daemon.baseURL, "Payments v2", "#e0714a");
  const auth = await createWorkStream(daemon.baseURL, "Auth Refresh", "#7b7ef0");
  const staleTarget = await createWorkStream(daemon.baseURL, "Stale Target", "#19b3b8");

  const liveTask = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Live checkout agent",
    intent: "Live checkout agent",
    workStreamId: payments.id,
    backlog: false,
  });
  const hibTask = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Backfill ledger table",
    intent: "Backfill ledger table",
    workStreamId: payments.id,
    backlog: false,
  });
  const backlogOne = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Backlog item one",
    intent: "Backlog item one",
    workStreamId: payments.id,
    backlog: true,
  });
  const backlogTwo = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Backlog item two",
    intent: "Backlog item two",
    workStreamId: null,
    backlog: true,
  });

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();

  // Wait for live session card to appear under All streams with Payments v2 marker.
  const tile = page.locator(".tile").filter({ hasText: "Live checkout agent" }).first();
  await expect(tile).toBeVisible({ timeout: 15_000 });
  await expect(tile.locator(".ws-tag", { hasText: "Payments v2" })).toBeVisible();

  // View 06 None + View 11: move running session from Session detail toolbar overflow menu.
  await tile.click();
  await expect(page.locator(".detail-head .ws-tag, .detail-sub .ws-tag")).toHaveCount(0);
  await page.getByRole("button", { name: "More session actions" }).click();
  await page.getByRole("menuitem", { name: "Move to work stream…" }).click();
  const moveDialog = page.getByRole("dialog", { name: "Move task to…" });
  await expect(moveDialog).toBeVisible();
  await shootEvidenceSkins(page, "11-move-picker");
  await moveDialog.getByRole("option", { name: /Auth Refresh/ }).click();
  await expect(moveDialog).toBeHidden();

  // Back to Board: card marker now reflects Auth Refresh.
  await page.getByRole("button", { name: "Back to the board" }).click();
  await expect(tile.locator(".ws-tag", { hasText: "Auth Refresh" })).toBeVisible();

  // Card right-click context menu moves back to Payments v2.
  await tile.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to work stream…" }).click();
  await page.getByRole("dialog", { name: "Move task to…" }).getByRole("option", { name: /Payments v2/ }).click();
  await expect(tile.locator(".ws-tag", { hasText: "Payments v2" })).toBeVisible();

  // View 12 & View 13: Hibernate a named-stream session so Backlog shows stream markers on BOTH
  // Hibernated and Queued cards under All streams, alongside the multi-select bar & Bulk edit.
  let hibSessionId = "";
  await expect
    .poll(
      async () => {
        const list = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
          id: string;
          state: string;
          agentSessionId?: string | null;
          task?: { id: string } | null;
        }>;
        const hit = list.find(
          (s) => s.task?.id === hibTask.id && s.state === "idle" && Boolean(s.agentSessionId),
        );
        if (hit) hibSessionId = hit.id;
        return hibSessionId;
      },
      { timeout: 30_000 },
    )
    .not.toBe("");
  const hibRes = await fetch(`${daemon.baseURL}/api/sessions/${hibSessionId}/hibernate`, {
    method: "POST",
  });
  expect(hibRes.ok, "hibernate named-stream session").toBe(true);
  const hibCard = page.locator(".bl-hib-card").filter({ hasText: "Backfill ledger table" });
  await expect(hibCard).toBeVisible({ timeout: 15_000 });
  await expect(hibCard.locator(".ws-tag", { hasText: "Payments v2" })).toBeVisible();

  const cardOne = page.locator(".bl-card").filter({ hasText: "Backlog item one" });
  const cardTwo = page.locator(".bl-card").filter({ hasText: "Backlog item two" });
  await cardOne.getByRole("checkbox").click();
  await cardTwo.getByRole("checkbox").click();

  const selbar = page.getByRole("toolbar", { name: "Selected backlog tasks" });
  await expect(selbar).toBeVisible();
  await expect(selbar.getByRole("button", { name: "Move to stream…" })).toBeVisible();
  await shootEvidenceSkins(page, "12-backlog-selection");

  // Bulk edit modal shows Work stream BulkRow under Triage with mixed-values hint.
  await selbar.getByRole("button", { name: "Edit 2 tasks…" }).click();
  const bulkDialog = page.getByRole("dialog", { name: "Edit 2 backlog tasks" });
  await expectContentClearsBorder(bulkDialog);
  await expect(bulkDialog.getByText(/Payments v2 ×1/)).toBeVisible();
  await expect(bulkDialog.getByText(/Default ×1/)).toBeVisible();
  await shootEvidenceSkins(page, "13-bulk-edit");
  await bulkDialog.getByRole("button", { name: "Work stream" }).click();
  await page.getByRole("option", { name: /Auth Refresh/ }).click();
  await bulkDialog.getByRole("button", { name: /Apply/ }).click();
  await expect(bulkDialog).toBeHidden();

  await expect(cardOne.locator(".ws-tag", { hasText: "Auth Refresh" })).toBeVisible();
  await expect(cardTwo.locator(".ws-tag", { hasText: "Auth Refresh" })).toBeVisible();

  // Direct Move to stream… shortcut moves both atomically back to Default.
  await selbar.getByRole("button", { name: "Move to stream…" }).click();
  const bulkMove = page.getByRole("dialog", { name: "Move 2 tasks to…" });
  await bulkMove.getByRole("option", { name: /Default/ }).click();
  await expect(cardOne.locator(".ws-tag")).toHaveCount(0);
  await expect(cardTwo.locator(".ws-tag")).toHaveCount(0);

  // Stale move target refusal: destination archived after Move picker opened -> actionable error & membership preserved.
  await tile.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to work stream…" }).click();
  const staleDialog = page.getByRole("dialog", { name: "Move task to…" });
  await expect(staleDialog.getByRole("option", { name: /Stale Target/ })).toBeVisible();
  // Archive Stale Target behind the scenes via API while picker is open.
  const staleDetail = (await (
    await fetch(`${daemon.baseURL}/api/work-streams/${staleTarget.id}`)
  ).json()) as { completion: { revision: string } };
  const archiveStale = await fetch(`${daemon.baseURL}/api/work-streams/${staleTarget.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revision: staleDetail.completion.revision }),
  });
  expect(archiveStale.ok).toBe(true);
  // Simulate a stale click racing with SSE removal: forward the real POST to the live daemon with
  // the now-archived staleTarget.id so the real daemon returns 409 and the popover shows its refusal.
  const staleResPromise = page.waitForResponse(
    (r) => r.url().endsWith(`/api/tasks/${liveTask.id}/update`) && r.request().method() === "POST",
  );
  await page.route(`**/api/tasks/${liveTask.id}/update`, async (route) => {
    if (route.request().method() === "POST") {
      await route.continue({
        postData: JSON.stringify({ workStreamId: staleTarget.id }),
      });
      return;
    }
    await route.continue();
  });
  await staleDialog.getByRole("option", { name: /Auth Refresh/ }).click();
  const staleRes = await staleResPromise;
  expect(staleRes.status()).toBe(409);
  await expect(staleDialog.getByRole("alert")).toContainText(/archived|open/i);
  await page.unroute(`**/api/tasks/${liveTask.id}/update`);
  await page.keyboard.press("Escape");
  await expect(staleDialog).toBeHidden();
  const liveAfterStale = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Array<{
    id: string;
    workStreamId: string | null;
  }>;
  expect(liveAfterStale.find((t) => t.id === liveTask.id)?.workStreamId).toBe(payments.id);
  expect(auth.id).toMatch(/^ws_/);

  // Bulk-edit rejection when a selected task leaves the backlog before Apply:
  // no partial updates, surviving task preserves its prior Default membership.
  await selbar.getByRole("button", { name: "Edit 2 tasks…" }).click();
  const rejectBulkDialog = page.getByRole("dialog", { name: "Edit 2 backlog tasks" });
  await expect(rejectBulkDialog).toBeVisible();
  await rejectBulkDialog.getByRole("button", { name: "Work stream" }).click();
  await page.getByRole("option", { name: /Payments v2/ }).click();
  // Wait for the live deletion to reach the open dialog before applying the stale selection.
  const delRes = await fetch(`${daemon.baseURL}/api/tasks/${backlogTwo.id}`, { method: "DELETE" });
  expect(delRes.ok).toBe(true);
  const departedWarning = rejectBulkDialog.getByRole("alert").filter({
    hasText: "1 selected task has left the backlog since this opened.",
  });
  await expect(departedWarning).toBeVisible();

  await rejectBulkDialog.getByRole("button", { name: /Apply/ }).click();
  // The refusal is a separate alert; the departed warning remains visible.
  const deletedTaskError = rejectBulkDialog.getByRole("alert").filter({
    hasText: "A selected task was deleted while this dialog was open, so nothing was changed. Close it and select again.",
  });
  await expect(deletedTaskError).toBeVisible();
  await expect(departedWarning).toBeVisible();
  await expect(rejectBulkDialog).toBeVisible();
  const afterReject = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Array<{
    id: string;
    workStreamId: string | null;
  }>;
  expect(afterReject.find((t) => t.id === backlogOne.id)?.workStreamId).toBeNull();
});
