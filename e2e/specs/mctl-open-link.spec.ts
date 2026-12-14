import { expect, test } from "../fixtures/test.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { Page } from "@playwright/test";

/**
 * The dashboard half of `mctl open`.
 *
 * `mctl open <item>` hands the operator a link of the form `#/fleet?session=<id>` or
 * `#/fleet?task=<id>`, and until now the dashboard had no address for one task or one session:
 * only `#/residents/<id>` was linkable. The unit tests in `test/mctl-open.test.ts` pin the string
 * the CLI prints and the router's codec; only this layer says that following that string in a
 * real browser, against a real daemon, puts the item on screen and then leaves the address as
 * plain `#/fleet`. Like the `/dispatch` routes `mctl open` reads, the links are headless mode's.
 *
 * No model tokens: the task is seeded straight into the backlog, and the session is the fake
 * agent of `e2e/fixtures/fake-agents.ts`.
 */

async function seedBacklogTask(daemon: DaemonHandle, title: string, intent: string): Promise<string> {
  const response = await fetch(`${daemon.baseURL}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repoRoot: daemon.repo, title, intent, backlog: true }),
  });
  expect(response.ok, `seeding "${title}" answered ${response.status}`).toBe(true);
  const task = (await response.json()) as { id?: string };
  expect(task.id, "the daemon returned the seeded task").toBeTruthy();
  return task.id!;
}

/** Headless mode is off by default; the one switch is in Settings, as `headless-mode-extras.spec.ts` uses it. */
async function turnOnHeadlessMode(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(daemon.baseURL + "/#/settings/feature-flags");
  const row = page.getByRole("button", { name: /^Headless mode:/ });
  if ((await row.getAttribute("aria-pressed")) !== "true") await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
}

/** Dispatch one SDK session through the dashboard's own form, and answer its id. */
async function dispatchSession(page: Page, daemon: DaemonHandle, goal: string): Promise<string> {
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(goal);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let id = "";
  await expect.poll(async () => {
    const sessions = (await (await fetch(daemon.baseURL + "/api/sessions")).json()) as Array<{ id: string; runtime: string }>;
    id = sessions.find((session) => session.runtime === "sdk")?.id ?? "";
    return id;
  }, { message: "the dispatched SDK session should appear", timeout: 60_000 }).not.toBe("");
  return id;
}

test("a #/fleet?task= link opens that task's editor and leaves a plain #/fleet behind", async ({ dashboard, daemon }) => {
  await turnOnHeadlessMode(dashboard, daemon);
  await seedBacklogTask(daemon, "Tidy the other shelf", "Not the one the link names.");
  const id = await seedBacklogTask(daemon, "Retire the legacy poller", "Rip out the poller and its dead config.");

  await dashboard.goto(daemon.baseURL + "/#/fleet?task=" + encodeURIComponent(id));

  const dialog = dashboard.getByRole("dialog", { name: "Edit a backlog task" });
  await expect(dialog).toBeVisible();
  // The editor is over the task the link names, not merely over some task.
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("Rip out the poller and its dead config.");
  await expectContentClearsBorder(dialog);
  // The link was consumed: a reload must not reopen the editor.
  await expect(dashboard).toHaveURL(/#\/fleet$/);
});

test("a link to a task this daemon does not hold opens nothing", async ({ dashboard, daemon }) => {
  await turnOnHeadlessMode(dashboard, daemon);
  await dashboard.goto(daemon.baseURL + "/#/fleet?task=no-such-task");
  await expect(dashboard.getByRole("dialog", { name: "Edit a backlog task" })).toHaveCount(0);
  // Nothing consumed the link, and nothing else on the page changed to say it had.
  await expect(dashboard).toHaveURL(/#\/fleet\?task=no-such-task$/);
});

test("with headless mode off a task link is left in the address and opens nothing", async ({ dashboard, daemon }) => {
  const id = await seedBacklogTask(daemon, "Retire the legacy poller", "Rip out the poller and its dead config.");
  await dashboard.goto(daemon.baseURL + "/#/fleet?task=" + encodeURIComponent(id));
  await expect(dashboard.getByRole("dialog", { name: "Edit a backlog task" })).toHaveCount(0);
  await expect(dashboard).toHaveURL(new RegExp("#/fleet\\?task=" + id + "$"));
});

test("a #/fleet?session= link selects that session and leaves a plain #/fleet behind", async ({ dashboard, daemon }) => {
  await turnOnHeadlessMode(dashboard, daemon);
  const id = await dispatchSession(dashboard, daemon, "check the linter config");
  // A fresh load holds no selection, so the link is what has to select the session.
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.reload();
  const detail = dashboard.getByRole("heading", { name: "Check the Linter Config", level: 2 });
  await expect(detail).toHaveCount(0);
  await dashboard.goto(daemon.baseURL + "/#/fleet?session=" + encodeURIComponent(id));
  await expect(detail).toBeVisible();
  await expect(dashboard).toHaveURL(/#\/fleet$/);
});
