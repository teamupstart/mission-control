import { expect, test } from "../fixtures/test.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import {
  createTask,
  createWorkStream,
  enableWorkStreams,
  setSkin,
  shootEvidence,
  shootEvidenceSkins,
} from "../fixtures/work-streams.ts";

// Admit primary checkouts under managed-session-completion so completing a task via
// POST /api/tasks/:id/complete keeps its real live SDK session open until opt-in closure.
test.use({ daemonEnv: { MC_E2E_TERMINAL_BOUNDARY: "1", MC_E2E_MIXED_EPISODE: "1" } });

test("Work streams page: create, edit, 1-48 validation, archived refusal, delete, Move/Cancel/session-close/stale/partial-failure completion, and 50-open creation & reopen cap", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(180_000);
  await enableWorkStreams(daemon.baseURL);
  expect(
    (
      await fetch(`${daemon.baseURL}/api/feature-flags`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "flag", id: "managed-session-completion", enabled: true }),
      })
    ).ok,
  ).toBe(true);
  await setSkin(daemon.baseURL, "orca-dark");

  const usedStream = await createWorkStream(daemon.baseURL, "Payments v2", "#e0714a");
  const invoiceTask = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Refactor invoice webhook",
    intent: "Refactor invoice webhook",
    workStreamId: usedStream.id,
    backlog: true,
  });

  await page.goto(`${daemon.baseURL}/#/work-streams`);
  await expect(page.getByRole("heading", { name: "Work streams", exact: true })).toBeVisible();
  await shootEvidenceSkins(page, "14-work-streams-page");

  // View 16 Option A: Create modal with single-row labelled swatches, close button, right-aligned footer, and 1-48 char bounds.
  await page.getByRole("button", { name: "New", exact: true }).click();
  const createDialog = page.getByRole("dialog", { name: "New work stream" });
  await expectContentClearsBorder(createDialog);
  await expect(createDialog.getByRole("button", { name: "Close", exact: true })).toBeVisible();
  const nameInput = createDialog.getByLabel("Name");
  const createSubmit = createDialog.getByRole("button", { name: "Create work stream" });
  await expect(createSubmit).toBeDisabled();
  // Verify 48-char boundary (input enforces maxLength 48).
  const maxName = "A".repeat(48);
  await nameInput.fill(`${maxName}Z`);
  await expect(nameInput).toHaveValue(maxName);
  await expect(createDialog.getByText("48 / 48")).toBeVisible();
  await expect(createSubmit).toBeEnabled();

  await nameInput.fill("Temp Scratch");
  await createDialog.getByRole("radio", { name: "Orchid" }).click();
  // Verify all 18 labelled swatches sit in a balanced 3-column grid inside the modal without overlap.
  const swatchRadios = createDialog.getByRole("radio");
  await expect(swatchRadios).toHaveCount(18);
  const firstBox = await swatchRadios.nth(0).boundingBox();
  const thirdBox = await swatchRadios.nth(2).boundingBox();
  const fourthBox = await swatchRadios.nth(3).boundingBox();
  const lastBox = await swatchRadios.nth(17).boundingBox();
  expect(firstBox).not.toBeNull();
  expect(thirdBox).not.toBeNull();
  expect(fourthBox).not.toBeNull();
  expect(lastBox).not.toBeNull();
  expect(Math.abs(firstBox!.y - thirdBox!.y)).toBeLessThan(4);
  expect(fourthBox!.y).toBeGreaterThan(firstBox!.y + firstBox!.height - 1);
  expect(Math.abs(firstBox!.x - fourthBox!.x)).toBeLessThan(4);
  expect(Math.abs(thirdBox!.x - lastBox!.x)).toBeLessThan(4);
  await shootEvidenceSkins(page, "16-create-modal");
  await createSubmit.click();
  await expect(createDialog).toBeHidden();
  await expect(page.getByText("Temp Scratch", { exact: true })).toBeVisible();

  // Edit Temp Scratch -> rename to "Temp Renamed" and switch colour to Rose, verifying persistence.
  const tempRow = page.locator("article").filter({ hasText: "Temp Scratch" });
  await tempRow.getByRole("button", { name: "Edit" }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit work stream" });
  await expectContentClearsBorder(editDialog);
  await editDialog.getByLabel("Name").fill("Temp Renamed");
  await editDialog.getByRole("radio", { name: "Rose" }).click();
  await editDialog.getByRole("button", { name: "Save changes" }).click();
  await expect(editDialog).toBeHidden();
  await expect(page.getByText("Temp Renamed", { exact: true })).toBeVisible();
  const afterEditList = (await (
    await fetch(`${daemon.baseURL}/api/work-streams?status=open`)
  ).json()) as { streams: Array<{ name: string; color: string }> };
  expect(afterEditList.streams.find((s) => s.name === "Temp Renamed")?.color).toBe("#ee6392");

  // View 17 Option A (never-used): Delete Temp Renamed permanently.
  await page.getByRole("button", { name: "Delete Temp Renamed" }).click();
  const deleteUnused = page.getByRole("dialog", { name: /Delete “Temp Renamed”/ });
  await expectContentClearsBorder(deleteUnused);
  await shootEvidenceSkins(page, "17-delete-unused");
  await deleteUnused.getByRole("button", { name: "Delete stream" }).click();
  await expect(deleteUnused).toBeHidden();
  await expect(page.getByText("Temp Renamed", { exact: true })).toHaveCount(0);

  // View 17 Option A (has_history): Delete Payments v2 refuses & offers Mark complete instead.
  await page.getByRole("button", { name: "Delete Payments v2" }).click();
  const deleteHistory = page.getByRole("dialog", { name: /Can't delete “Payments v2”/ });
  await expectContentClearsBorder(deleteHistory);
  await shootEvidenceSkins(page, "17-delete-history");
  await deleteHistory.getByRole("button", { name: "Mark complete instead" }).click();

  // View 18 Option A: Mark complete modal with unselected mandatory backlog radios.
  const completeDialog = page.getByRole("dialog", { name: "Mark Payments v2 complete" });
  await expectContentClearsBorder(completeDialog);
  await expect(completeDialog.getByRole("radio", { name: /Move 1 task to Default/ })).toBeVisible();
  const submitBtn = completeDialog.getByRole("button", { name: /Mark complete|Move 1|Cancel 1/ });
  await expect(submitBtn).toBeDisabled();

  // Pick Cancel 1 backlog task so task history stays on the archived stream for View 15.
  await completeDialog.getByRole("radio", { name: /Cancel 1 backlog task/ }).check();
  await expect(completeDialog.getByRole("button", { name: "Cancel 1 & mark complete" })).toBeEnabled();
  await completeDialog.getByRole("button", { name: "Cancel 1 & mark complete" }).click();
  await expect(completeDialog).toBeHidden();
  const usedStreamAfterCancel = (await (
    await fetch(`${daemon.baseURL}/api/work-streams/${usedStream.id}`)
  ).json()) as { stream: { status: string } };
  expect(usedStreamAfterCancel.stream.status).toBe("archived");
  const tasksAfterCancel = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Array<{
    id: string;
    status: string;
    workStreamId: string | null;
  }>;
  const cancelledInvoice = tasksAfterCancel.find((t) => t.id === invoiceTask.id);
  expect(cancelledInvoice?.status).toBe("cancelled");
  expect(cancelledInvoice?.workStreamId).toBe(usedStream.id);

  // Archived-name refusal in Create modal while Payments v2 is archived.
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(createDialog).toBeVisible();
  await createDialog.getByLabel("Name").fill("Payments v2");
  await createDialog.getByRole("button", { name: "Create work stream" }).click();
  await expect(createDialog.getByRole("alert")).toContainText(/Payments v2 is archived/i);
  await createDialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(createDialog).toBeHidden();

  // View 15 Option B (D29): Expand Completed section & accordion row -> fetches archived task history on demand.
  await page.getByRole("button", { name: /Jump to Completed \(1\)/ }).click();
  const accordionBtn = page.getByRole("button", { name: /Payments v2/ }).first();
  await accordionBtn.click();
  await expect(page.getByText("Refactor invoice webhook")).toBeVisible();
  await shootEvidenceSkins(page, "15-completed-history");

  // Orca Light screenshot of Work streams page with expanded Completed history.
  await setSkin(daemon.baseURL, "orca-light");
  await page.reload();
  await page.getByRole("button", { name: /Completed work streams \(1\)/ }).click();
  await page.getByRole("button", { name: /Payments v2/ }).first().click();
  await expect(page.getByText("Refactor invoice webhook")).toBeVisible();
  await shootEvidence(page, "14-15-work-streams-page-light");
  await setSkin(daemon.baseURL, "orca-dark");

  // Move-to-Default completion choice + open-session decline + stale revision refresh + partial failure banners.
  const sessionKeep = await createWorkStream(daemon.baseURL, "Session Keep", "#19b3b8");
  const keepTask = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Finished keep session",
    intent: "Finished keep session",
    kind: "chat",
    workStreamId: sessionKeep.id,
    backlog: false,
  });
  const keepBacklog1 = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Carry over to Default",
    intent: "Carry over to Default",
    workStreamId: sessionKeep.id,
    backlog: true,
  });
  // Wait for session to spawn, enroll its managed episode, and reach idle, then complete the task
  // via the real daemon API so both SQLite and Registry record `done` while its live SDK session stays open.
  let keepSessionId = "";
  await expect.poll(async () => {
    const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
      id: string;
      state: string;
      task?: { id: string } | null;
      managedEpisode?: { id: string; refusal?: string | null } | null;
    }>;
    const hit = sessions.find(
      (s) => s.task?.id === keepTask.id && s.state === "idle" && Boolean(s.managedEpisode && !s.managedEpisode.refusal),
    );
    if (hit) keepSessionId = hit.id;
    return keepSessionId;
  }, { timeout: 30_000 }).not.toBe("");
  const completeKeepRes = await fetch(`${daemon.baseURL}/api/tasks/${keepTask.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ outcome: "Finished keep session" }),
  });
  expect(completeKeepRes.ok).toBe(true);

  await page.goto(`${daemon.baseURL}/#/work-streams`);
  const keepRow = page.locator("article").filter({ hasText: "Session Keep" });
  await keepRow.getByRole("button", { name: "Complete" }).click();
  const keepDialog = page.getByRole("dialog", { name: "Mark Session Keep complete" });
  await expectContentClearsBorder(keepDialog);
  const closeSessionsBox = keepDialog.getByRole("checkbox", { name: /Close 1 open session/ });
  await expect(closeSessionsBox).toBeVisible();
  await expect(closeSessionsBox).not.toBeChecked();
  await expect(keepDialog.getByRole("radio", { name: /Move 1 task to Default/ })).toBeVisible();
  await shootEvidenceSkins(page, "18-mark-complete");

  // Stale revision recovery: add a second backlog task while modal is open -> submit -> stale alert -> Refresh state.
  const keepBacklog2 = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Late arriving backlog task",
    intent: "Late arriving backlog task",
    workStreamId: sessionKeep.id,
    backlog: true,
  });
  await keepDialog.getByRole("radio", { name: /Move 1 task to Default/ }).check();
  await keepDialog.getByRole("button", { name: "Move 1 & mark complete" }).click();
  await expect(keepDialog.getByRole("alert")).toBeVisible();
  await keepDialog.getByRole("button", { name: "Refresh state" }).click();
  await expect(keepDialog.getByRole("radio", { name: /Move 2 tasks to Default/ })).toBeVisible();

  // Partial cancellation failure banner (UI path when one task fails cleanup): stream stays open.
  await page.route(`**/api/work-streams/${sessionKeep.id}/complete`, async (route) => {
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        ok: false,
        reason: "partial_cancel_failure",
        error: "1 of 2 backlog tasks could not be cancelled.",
        failedCancellations: [{ taskId: keepBacklog1.id, title: "Carry over to Default", error: "worktree busy" }],
      }),
    });
  });
  await keepDialog.getByRole("radio", { name: /Cancel 2 backlog tasks/ }).check();
  await keepDialog.getByRole("button", { name: "Cancel 2 & mark complete" }).click();
  await expect(keepDialog.getByRole("alert")).toContainText(/Carry over to Default: worktree busy/);
  await shootEvidenceSkins(page, "18-mark-complete-failure");
  await page.unroute(`**/api/work-streams/${sessionKeep.id}/complete`);

  // Decline closing the open session (closeSessions: false) and move both backlog tasks to Default.
  const declineReqPromise = page.waitForRequest(
    (r) => r.url().endsWith(`/api/work-streams/${sessionKeep.id}/complete`) && r.method() === "POST",
  );
  await keepDialog.getByRole("radio", { name: /Move 2 tasks to Default/ }).check();
  await keepDialog.getByRole("button", { name: "Move 2 & mark complete" }).click();
  const declineReq = await declineReqPromise;
  expect(declineReq.postDataJSON()).toMatchObject({
    backlog: "move-to-default",
    closeSessions: false,
  });
  await expect(keepDialog).toBeHidden();
  const sessionKeepAfterMove = (await (
    await fetch(`${daemon.baseURL}/api/work-streams/${sessionKeep.id}`)
  ).json()) as { stream: { status: string } };
  expect(sessionKeepAfterMove.stream.status).toBe("archived");
  const tasksAfterMove = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Array<{
    id: string;
    status: string;
    workStreamId: string | null;
  }>;
  const movedTask1 = tasksAfterMove.find((t) => t.id === keepBacklog1.id);
  const movedTask2 = tasksAfterMove.find((t) => t.id === keepBacklog2.id);
  expect(movedTask1?.status).toBe("backlog");
  expect(movedTask1?.workStreamId).toBeNull();
  expect(movedTask2?.status).toBe("backlog");
  expect(movedTask2?.workStreamId).toBeNull();
  const sessionsAfterDecline = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
    id: string;
  }>;
  expect(sessionsAfterDecline.some((s) => s.id === keepSessionId)).toBe(true);

  // Real unintercepted opt-in session closure (`closeSessions: true`): archives stream AND actually closes the live session.
  const sessionClose = await createWorkStream(daemon.baseURL, "Session Close", "#7b7ef0");
  const closeTask = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Finished close session",
    intent: "Finished close session",
    kind: "chat",
    workStreamId: sessionClose.id,
    backlog: false,
  });
  let closeSessionId = "";
  await expect.poll(async () => {
    const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
      id: string;
      state: string;
      task?: { id: string } | null;
      managedEpisode?: { id: string; refusal?: string | null } | null;
    }>;
    const hit = sessions.find(
      (s) => s.task?.id === closeTask.id && s.state === "idle" && Boolean(s.managedEpisode && !s.managedEpisode.refusal),
    );
    if (hit) closeSessionId = hit.id;
    return closeSessionId;
  }, { timeout: 30_000 }).not.toBe("");
  const completeCloseRes = await fetch(`${daemon.baseURL}/api/tasks/${closeTask.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ outcome: "Finished close session" }),
  });
  expect(completeCloseRes.ok).toBe(true);

  await page.goto(`${daemon.baseURL}/#/work-streams`);
  const closeRow = page.locator("article").filter({ hasText: "Session Close" });
  await closeRow.getByRole("button", { name: "Complete" }).click();
  const closeDialog = page.getByRole("dialog", { name: "Mark Session Close complete" });
  await closeDialog.getByRole("checkbox", { name: /Close 1 open session/ }).check();
  const realCloseResPromise = page.waitForResponse(
    (r) => r.url().endsWith(`/api/work-streams/${sessionClose.id}/complete`) && r.request().method() === "POST",
  );
  await closeDialog.getByRole("button", { name: "Mark complete" }).click();
  const realCloseRes = await realCloseResPromise;
  expect(realCloseRes.ok()).toBe(true);
  expect(realCloseRes.request().postDataJSON()).toMatchObject({ closeSessions: true });
  const realCloseBody = (await realCloseRes.json()) as {
    ok: boolean;
    stream: { status: string };
    closedSessions: string[];
    sessionCloseFailures: unknown[];
  };
  expect(realCloseBody.ok).toBe(true);
  expect(realCloseBody.stream.status).toBe("archived");
  expect(realCloseBody.closedSessions).toEqual([closeSessionId]);
  expect(realCloseBody.sessionCloseFailures).toEqual([]);
  await expect(closeDialog).toBeHidden();
  await expect.poll(async () => {
    const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
      id: string;
      state: string;
    }>;
    const live = sessions.find((s) => s.id === closeSessionId);
    return !live || live.state === "exited";
  }, { timeout: 15_000 }).toBe(true);

  // Also verify partial session-close failure banner (`sessionCloseFailures`) keeps stream archived with warning.
  const sessionCloseWarn = await createWorkStream(daemon.baseURL, "Session Close Warn", "#b9c33a");
  const warnTask = await createTask(daemon.baseURL, {
    repoRoot: daemon.repo,
    title: "Finished close warn session",
    intent: "Finished close warn session",
    kind: "chat",
    workStreamId: sessionCloseWarn.id,
    backlog: false,
  });
  let warnSessionId = "";
  await expect.poll(async () => {
    const sessions = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
      id: string;
      state: string;
      task?: { id: string } | null;
      managedEpisode?: { id: string; refusal?: string | null } | null;
    }>;
    const hit = sessions.find(
      (s) => s.task?.id === warnTask.id && s.state === "idle" && Boolean(s.managedEpisode && !s.managedEpisode.refusal),
    );
    if (hit) warnSessionId = hit.id;
    return warnSessionId;
  }, { timeout: 30_000 }).not.toBe("");
  const completeWarnRes = await fetch(`${daemon.baseURL}/api/tasks/${warnTask.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ outcome: "Finished close warn session" }),
  });
  expect(completeWarnRes.ok).toBe(true);

  await page.goto(`${daemon.baseURL}/#/work-streams`);
  const warnRow = page.locator("article").filter({ hasText: "Session Close Warn" });
  await warnRow.getByRole("button", { name: "Complete" }).click();
  const warnDialog = page.getByRole("dialog", { name: "Mark Session Close Warn complete" });
  await warnDialog.getByRole("checkbox", { name: /Close 1 open session/ }).check();
  await page.route(`**/api/work-streams/${sessionCloseWarn.id}/complete`, async (route) => {
    const real = await route.fetch();
    const json = (await real.json()) as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...json,
        sessionCloseFailures: [{ sessionId: warnSessionId, error: "simulated close timeout" }],
      }),
    });
  });
  await warnDialog.getByRole("button", { name: "Mark complete" }).click();
  await expect(warnDialog.getByRole("status")).toContainText(/simulated close timeout/);
  await warnDialog.getByRole("button", { name: "Done" }).click();
  await expect(warnDialog).toBeHidden();
  await page.unroute(`**/api/work-streams/${sessionCloseWarn.id}/complete`);

  // Manual creation cap & manual reopen cap at 50 open streams vs 49 open streams succeeding.
  const fillerIds: string[] = [];
  for (let i = 1; i <= 50; i += 1) {
    const s = await createWorkStream(daemon.baseURL, `Cap Stream ${String(i).padStart(2, "0")}`, "#b9c33a");
    fillerIds.push(s.id);
  }
  await page.reload();
  await expect(page.getByText("50 of 50")).toBeVisible();

  // Manual creation at 50 of 50 is refused with cap error and preserves count.
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(createDialog).toBeVisible();
  await createDialog.getByLabel("Name").fill("Over Cap Stream");
  await createDialog.getByRole("button", { name: "Create work stream" }).click();
  await expect(createDialog.getByRole("alert")).toContainText(/50|cap|limit/i);
  await expect(createDialog).toBeVisible();
  await createDialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(createDialog).toBeHidden();
  await expect(page.getByText("50 of 50")).toBeVisible();

  // Manual reopen at 50 of 50 is refused with cap error.
  await page.getByRole("button", { name: /Jump to Completed/ }).click();
  const paymentsCompletedRow = page.locator(".ws-arch-row").filter({ hasText: "Payments v2" });
  await paymentsCompletedRow.getByRole("button", { name: "Reopen" }).click();
  await expect(page.getByRole("alert")).toContainText(/50|cap|limit/i);
  await expect(paymentsCompletedRow).toBeVisible();

  // Delete one filler stream (49 open) -> manual creation now succeeds and reaches 50 of 50.
  const dropOne = await fetch(`${daemon.baseURL}/api/work-streams/${fillerIds[0]}`, {
    method: "DELETE",
  });
  expect(dropOne.ok).toBe(true);
  await expect(page.getByText("49 of 50")).toBeVisible();

  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(createDialog).toBeVisible();
  await createDialog.getByLabel("Name").fill("Within Cap Stream");
  await createDialog.getByRole("button", { name: "Create work stream" }).click();
  await expect(createDialog).toBeHidden();
  await expect(page.getByText("50 of 50")).toBeVisible();

  // Drop another filler stream (49 open) -> manual reopen now succeeds and reaches 50 of 50.
  const dropTwo = await fetch(`${daemon.baseURL}/api/work-streams/${fillerIds[1]}`, {
    method: "DELETE",
  });
  expect(dropTwo.ok).toBe(true);
  await expect(page.getByText("49 of 50")).toBeVisible();
  await paymentsCompletedRow.getByRole("button", { name: "Reopen" }).click();
  await expect(page.getByText("50 of 50")).toBeVisible();
  await expect(paymentsCompletedRow).toHaveCount(0);
});
