import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

// The Complete dialog's confirm button makes one daemon call, `POST /api/sessions/:id/complete-and-close`,
// which records the task and then closes the session. This drives the real dashboard against the
// built daemon and checks the consequence a person sees: the request, the task done with the note
// typed into the dialog, and the session gone from the rail.

test.afterEach(async ({ daemon }, info) => {
  if (info.status !== info.expectedStatus) console.log(daemon.readLog());
});

interface TaskRow {
  id: string; title: string; intent: string; status: string; outcome?: string | null; sessionId: string | null;
}

async function taskFor(daemon: DaemonHandle, intent: string): Promise<TaskRow | undefined> {
  const response = await fetch(daemon.baseURL + "/api/tasks");
  return ((await response.json()) as TaskRow[]).find((task) => task.intent === intent);
}

async function dispatch(page: Page, daemon: DaemonHandle, intent: string): Promise<TaskRow> {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => taskFor(daemon, intent), { timeout: 45_000 }).toMatchObject({ status: "running" });
  const task = (await taskFor(daemon, intent))!;
  const row = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
  await expect(row.locator(".rail-state")).toHaveText("idle", { timeout: 45_000 });
  await row.click();
  await expect(row).toHaveAttribute("aria-current", "true");
  return task;
}

test("Complete & close sends one session-scoped request, marks the task done with the note and closes the session", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const task = await dispatch(dashboard, daemon, "Complete through the one daemon operation");
  await dashboard.locator(".console-detail").getByRole("button", { name: /^complete$/i }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Complete task and close session" });
  await expectContentClearsBorder(dialog);
  await dialog.getByPlaceholder("Add a note, e.g. shipped in PR #193").fill("shipped in PR #193");

  const requests: string[] = [];
  dashboard.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/(sessions\/[^/]+\/complete-and-close|tasks\/[^/]+\/complete|sessions\/[^/]+\/kill)$/.test(request.url())) {
      requests.push(new URL(request.url()).pathname.replace(/\/[^/]+(?=\/(complete-and-close|complete|kill)$)/, "/:id"));
    }
  });
  await dialog.getByRole("button", { name: "Complete & close" }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => taskFor(daemon, task.intent), { timeout: 120_000 }).toMatchObject({ status: "done", outcome: "shipped in PR #193" });
  await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title })).toHaveCount(0, { timeout: 60_000 });
  // The dialog made the one daemon call; the daemon ran the task and stop routes itself.
  expect(requests).toEqual(["/api/sessions/:id/complete-and-close"]);
});
