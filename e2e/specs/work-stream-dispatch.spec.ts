import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import {
  createWorkStream,
  enableWorkStreams,
  setLayout,
  setSkin,
  shootEvidenceSkins,
} from "../fixtures/work-streams.ts";

test("Dispatch paired Repository | Work stream row, filter seeding, inline creation swap, exact Single & Ensemble Wave 1 membership", async ({
  dashboard: page,
  daemon,
}) => {
  await enableWorkStreams(daemon.baseURL);
  await setLayout(daemon.baseURL, "board");
  await setSkin(daemon.baseURL, "orca-dark");

  const payments = await createWorkStream(daemon.baseURL, "Payments v2", "#e0714a");
  const archivedLegacy = await createWorkStream(daemon.baseURL, "Legacy Launch", "#cc66e0");
  const archDetail = (await (
    await fetch(`${daemon.baseURL}/api/work-streams/${archivedLegacy.id}`)
  ).json()) as { completion: { revision: string } };
  const archRes = await fetch(`${daemon.baseURL}/api/work-streams/${archivedLegacy.id}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revision: archDetail.completion.revision }),
  });
  expect(archRes.ok).toBe(true);

  await page.goto(`${daemon.baseURL}/#/fleet?stream=${payments.id}`);
  await page.reload();

  // Open Dispatch while filtered to Payments v2 -> preselected from fleet filter (View 07 Option A).
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const wsCombo = dialog.getByRole("button", { name: "Work stream" });
  await expect(wsCombo).toContainText("Payments v2");
  await expect(dialog.getByText("Preselected from fleet filter")).toBeVisible();
  await shootEvidenceSkins(page, "07-dispatch-modal");

  // Reset to Default clears preselection.
  await dialog.getByRole("button", { name: "Reset to Default" }).click();
  await expect(wsCombo).toContainText("Default");
  await expect(dialog.getByText("Preselected from fleet filter")).toHaveCount(0);

  // View 08 Option A: Inline creation swap inside combobox (zero modal stacking).
  await wsCombo.click();
  await page.getByRole("button", { name: "New work stream…" }).click();
  await expect(page.getByText("0 / 48")).toBeVisible();
  await page.getByPlaceholder("e.g. Payments v2").fill("Payments v2");
  await page.getByRole("button", { name: "Create & select" }).click();
  await expect(page.getByRole("alert")).toContainText(/already exists/i);

  // Archived-name refusal inside inline creation swap preserves current draft selection and creates no new stream.
  await page.getByPlaceholder("e.g. Payments v2").fill("Legacy Launch");
  await page.getByRole("button", { name: "Create & select" }).click();
  await expect(page.getByRole("alert")).toContainText(/Legacy Launch.*archived/i);
  await shootEvidenceSkins(page, "08-inline-creation-refusal");
  await expect(wsCombo).toContainText("Default");
  const afterArchivedRefusal = (await (
    await fetch(`${daemon.baseURL}/api/work-streams?status=open`)
  ).json()) as { streams: Array<{ name: string }> };
  expect(afterArchivedRefusal.streams.map((s) => s.name)).toEqual(["Payments v2"]);

  await page.getByPlaceholder("e.g. Payments v2").fill("Checkout Q3");
  await page.getByRole("radio", { name: "Cyan" }).click();
  await shootEvidenceSkins(page, "08-inline-creation");
  await page.getByRole("button", { name: "Create & select" }).click();
  await expect(wsCombo).toContainText("Checkout Q3");

  // Resolve exact Checkout Q3 stream id from API so membership assertions check exact equality.
  const listRes = await fetch(`${daemon.baseURL}/api/work-streams?status=open`);
  const listBody = (await listRes.json()) as { streams: Array<{ id: string; name: string }> };
  const checkoutQ3 = listBody.streams.find((s) => s.name === "Checkout Q3");
  expect(checkoutQ3).toBeDefined();

  // View 10 Option A: Switch to Ensemble mode -> shared top Repo | Work stream + complete Wave 1 summary with judge.
  await dialog.getByRole("radio", { name: "Ensemble" }).click();
  await expect(dialog.getByRole("button", { name: "Work stream" })).toContainText("Checkout Q3");
  await expect(dialog.getByText("Wave 1: 3 member tasks + judge")).toBeVisible();
  await expect(dialog.getByText("All join Checkout Q3")).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    await page.setViewportSize({ width: 1280, height: 1260 });
    await dialog.getByText("Wave 1: 3 member tasks + judge").scrollIntoViewIfNeeded();
    await shootEvidenceSkins(page, "10-ensemble-dispatch");
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  // Switch back to Single, pick a repository, add task to backlog, verify exact Checkout Q3 membership.
  await dialog.getByRole("radio", { name: "Single agent" }).click();
  const repoInput = dialog.getByPlaceholder("search repos or type a path…");
  await repoInput.fill(daemon.repo);
  await dialog.getByPlaceholder("What should this agent do?").fill("Ship Q3 checkout flow");
  await dialog.getByRole("button", { name: "Add to backlog" }).click();
  await expect(dialog).toBeHidden();

  const tasksRes = await fetch(`${daemon.baseURL}/api/tasks`);
  const tasks = (await tasksRes.json()) as Array<{
    id: string;
    title: string;
    intent: string;
    workStreamId: string | null;
  }>;
  const created = tasks.find(
    (t) => t.intent.includes("Ship Q3 checkout flow") || t.title.includes("Ship Q3 checkout"),
  );
  expect(created, "dispatched single-agent task must exist").toBeDefined();
  expect(created!.workStreamId).toBe(checkoutQ3!.id);

  // Launch an Ensemble assigned to Checkout Q3: first review under Payments v2, then switch to
  // Checkout Q3 to prove changing Work stream invalidates the prior review and requires a fresh Review launch.
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: "Ensemble" }).click();
  await dialog.getByRole("button", { name: "Work stream" }).click();
  await page.getByRole("option", { name: /Payments v2/ }).click();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dialog.getByPlaceholder("What should this agent do?").fill("Compare Q3 checkout retry designs");
  await dialog.getByRole("button", { name: "Review launch" }).click();
  await expect(dialog.getByText("Reviewed ✓")).toBeVisible();

  // Changing the Work stream after review must invalidate the review and require a fresh Review launch.
  await dialog.getByRole("button", { name: "Work stream" }).click();
  await page.getByRole("option", { name: /Checkout Q3/ }).click();
  await expect(dialog.getByText("Reviewed ✓")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Review launch" })).toBeVisible();

  await dialog.getByRole("button", { name: "Review launch" }).click();
  await expect(dialog.getByText("Reviewed ✓")).toBeVisible();
  const ensNamedPromise = page.waitForResponse(
    (r) => r.url().endsWith("/api/ensembles") && r.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: /Launch 3 agents/ }).click();
  const ensNamedRes = await ensNamedPromise;
  expect(ensNamedRes.ok()).toBe(true);
  expect(ensNamedRes.request().postDataJSON()).toMatchObject({ workStreamId: checkoutQ3!.id });
  const ensNamedBody = (await ensNamedRes.json()) as { run: { id: string } };
  await expect.poll(async () => {
    const detail = (await (
      await fetch(`${daemon.baseURL}/api/ensembles/${ensNamedBody.run.id}`)
    ).json()) as { members: Array<{ taskId: string | null }> };
    const memberTaskIds = detail.members.map((m) => m.taskId).filter((id): id is string => Boolean(id));
    if (memberTaskIds.length < 3) return null;
    const allTasks = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Array<{
      id: string;
      workStreamId: string | null;
    }>;
    return memberTaskIds.map((id) => allTasks.find((t) => t.id === id)?.workStreamId ?? "missing");
  }, { timeout: 20_000 }).toEqual([checkoutQ3!.id, checkoutQ3!.id, checkoutQ3!.id]);

  // Launch an Ensemble with explicit Default selection and verify workStreamId === null inheritance.
  await page.goto(`${daemon.baseURL}/#/fleet?stream=${checkoutQ3!.id}`);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("radio", { name: "Ensemble" }).click();
  await dialog.getByRole("button", { name: "Reset to Default" }).click();
  await expect(dialog.getByText("All join Default")).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dialog.getByPlaceholder("What should this agent do?").fill("Default stream ensemble check");
  await dialog.getByRole("button", { name: "Review launch" }).click();
  await expect(dialog.getByText("Reviewed ✓")).toBeVisible();
  const ensDefaultPromise = page.waitForResponse(
    (r) => r.url().endsWith("/api/ensembles") && r.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: /Launch 3 agents/ }).click();
  const ensDefaultRes = await ensDefaultPromise;
  expect(ensDefaultRes.ok()).toBe(true);
  expect(ensDefaultRes.request().postDataJSON()).toMatchObject({ workStreamId: null });
  const ensDefaultBody = (await ensDefaultRes.json()) as { run: { id: string } };
  await expect.poll(async () => {
    const detail = (await (
      await fetch(`${daemon.baseURL}/api/ensembles/${ensDefaultBody.run.id}`)
    ).json()) as { members: Array<{ taskId: string | null }> };
    const memberTaskIds = detail.members.map((m) => m.taskId).filter((id): id is string => Boolean(id));
    if (memberTaskIds.length < 3) return null;
    const allTasks = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Array<{
      id: string;
      workStreamId: string | null;
    }>;
    return memberTaskIds.map((id) => {
      const found = allTasks.find((t) => t.id === id);
      return found ? found.workStreamId : "missing";
    });
  }, { timeout: 20_000 }).toEqual([null, null, null]);
});
