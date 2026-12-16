import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";

const EVIDENCE = artifactsDir("task-worktree-return");
test.afterEach(async ({ daemon }, info) => {
  if (info.status !== info.expectedStatus) console.log(daemon.readLog());
});
interface TaskRow {
  id: string; title: string; intent: string; status: string; sessionId: string | null;
  worktreePath: string | null; worktreeLeaseId: string | null;
  extraRepos: Array<{ worktreePath: string | null; worktreeLeaseId: string | null }>;
}
async function taskFor(daemon: DaemonHandle, intent: string): Promise<TaskRow | undefined> {
  const response = await fetch(`${daemon.baseURL}/api/tasks`);
  return ((await response.json()) as TaskRow[]).find((task) => task.intent === intent);
}
function slotState(daemon: DaemonHandle, path: string): string | undefined {
  return withDaemonDb(daemon, (db) => (db.prepare("SELECT state FROM worktree_slots WHERE path = ?").get(path) as { state: string } | undefined)?.state);
}
async function dispatch(page: Page, daemon: DaemonHandle, intent: string, multi = false): Promise<TaskRow> {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  if (multi) {
    await dialog.getByRole("button", { name: "Add another repo" }).click();
    await dialog.getByPlaceholder("repo to attach…").fill(daemon.secondRepo);
    await page.keyboard.press("Escape");
    await dialog.getByRole("button", { name: "Attach repo" }).click();
  }
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await expectContentClearsBorder(dialog);
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => taskFor(daemon, intent), { timeout: 45_000 }).toMatchObject({ status: "running", worktreePath: expect.any(String) });
  const task = (await taskFor(daemon, intent))!;
  const row = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
  // A running task can still be launching its first turn. Act on its settled session,
  // rather than selecting a startup row before native identity/SSE binding finishes.
  await expect(row.locator(".rail-state")).toHaveText("idle", { timeout: 45_000 });
  await row.click();
  await expect(row).toHaveAttribute("aria-current", "true");
  await expect(page.locator(".console-detail")).toBeVisible();
  return task;
}
async function capture(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, fullPage: true, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/task-worktree-return/${name}.png`);
}

test("Complete closes the session and retains both owned worktrees and their local changes", async ({ dashboard, daemon }) => {
  test.setTimeout(240_000);
  const first = await dispatch(dashboard, daemon, "Complete the multi repo return test", true);
  const paths = [first.worktreePath!, first.extraRepos[0]!.worktreePath!];
  for (const path of paths) writeFileSync(join(path, "remaining-local-work.md"), "Keep this work through completion.\n");
  await dashboard.locator(".console-detail").getByRole("button", { name: /^complete$/i }).click();
  const complete = dashboard.getByRole("dialog", { name: "Complete task and close session" });
  await expect(complete).toContainText("clean quarantined pool slots");
  await expect(complete).toContainText("Other task-owned worktrees follow retention.");
  await expect(complete).toContainText("The retention window starts when the last tracked session using the worktrees leaves.");
  await expect(complete).toContainText("Automatic cleanup requires clean worktrees with commits published to origin.");
  await expectContentClearsBorder(complete);
  await capture(dashboard, "complete-return-confirmation");
  await complete.getByRole("button", { name: "Complete & close" }).click();
  await expect(complete).toBeHidden({ timeout: 1500 });
  await expect.poll(() => taskFor(daemon, first.intent), { timeout: 120_000 }).toMatchObject({
    status: "done", worktreePath: first.worktreePath, worktreeLeaseId: first.worktreeLeaseId,
    extraRepos: [{ worktreePath: paths[1], worktreeLeaseId: first.extraRepos[0]!.worktreeLeaseId }],
  });
  for (const path of paths) {
    expect(slotState(daemon, path)).toBe("leased");
    expect(readFileSync(join(path, "remaining-local-work.md"), "utf8")).toBe("Keep this work through completion.\n");
  }
  await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: first.title })).toHaveCount(0);
  await capture(dashboard, "completed-slots-retained");
});

test("Reset and a later clean Kill both retain the checkout", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const first = await dispatch(dashboard, daemon, "Reset then kill the clean task");
  writeFileSync(join(first.worktreePath!, "discard-on-reset.md"), "Reset removes this.\n");
  await dashboard.locator(".console-detail").getByRole("button", { name: /reset/ }).click();
  const reset = dashboard.getByRole("dialog", { name: "Reset session to origin" });
  await expectContentClearsBorder(reset);
  await reset.getByRole("button", { name: "Reset & clear" }).click();
  await expect(reset).toBeHidden();
  await expect.poll(() => taskFor(daemon, first.intent)).toMatchObject({ status: "cancelled", sessionId: null, worktreePath: first.worktreePath });
  expect(slotState(daemon, first.worktreePath!)).toBe("leased");
  expect(existsSync(join(first.worktreePath!, "discard-on-reset.md"))).toBe(false);
  await dashboard.locator(".console-detail").getByRole("button", { name: /kill$/i }).click();
  const kill = dashboard.getByRole("dialog", { name: "Kill session" });
  await expect(kill).toContainText("all are clean, published to origin, and unused");
  await expect(kill).toContainText("automatically after the configured retention window");
  await expectContentClearsBorder(kill);
  await capture(dashboard, "safe-kill-confirmation");
  await kill.getByRole("button", { name: "Kill", exact: true }).click();
  await expect(kill).toBeHidden();
  await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: first.title })).toHaveCount(0);
  expect(await taskFor(daemon, first.intent)).toMatchObject({
    status: "cancelled", worktreePath: first.worktreePath, worktreeLeaseId: first.worktreeLeaseId,
  });
  expect(slotState(daemon, first.worktreePath!)).toBe("leased");
});

test("Kill retains ignored local work and leaves manual cleanup available", async ({ dashboard, daemon }) => {
  const first = await dispatch(dashboard, daemon, "Preserve ignored notes on Kill");
  const path = first.worktreePath!;
  const git = (...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  const exclude = git("rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
  appendFileSync(exclude, "\nprivate-notes.txt\n");
  writeFileSync(join(path, "private-notes.txt"), "Keep these ignored notes.\n");
  expect(git("status", "--porcelain", "--untracked-files=all")).toBe("");
  await dashboard.locator(".console-detail").getByRole("button", { name: /^kill$/i }).click();
  const kill = dashboard.getByRole("dialog", { name: "Kill session" });
  await expectContentClearsBorder(kill);
  await expect(kill).toContainText("clean quarantined pool slots");
  await capture(dashboard, "kill-retained-checkout");
  await kill.getByRole("button", { name: "Kill", exact: true }).click();
  await expect(kill).toBeHidden();
  await expect(dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: first.title })).toHaveCount(0);
  await expect.poll(() => taskFor(daemon, first.intent)).toMatchObject({
    status: "failed", worktreePath: path, worktreeLeaseId: first.worktreeLeaseId,
  });
  expect(slotState(daemon, path)).toBe("leased");
  expect(readFileSync(join(path, "private-notes.txt"), "utf8")).toBe("Keep these ignored notes.\n");
  await expect(async () => {
    await dashboard.keyboard.press("Shift+P");
    await expect(dashboard.getByRole("dialog", { name: "Sitrep" })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  const sitrep = dashboard.getByRole("dialog", { name: "Sitrep" });
  await expectContentClearsBorder(sitrep);
  await expect(sitrep.locator(".report-row", { hasText: first.title }).getByRole("button", { name: "Clean up" })).toBeVisible();
  await capture(dashboard, "ignored-work-retained");
  console.log("OBSERVED Kill preserved ignored notes, retained the lease, and kept manual cleanup available");
});

test("Shipping search opens Auto-complete tasks above YOLO, with CodeRabbit follow-up last", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1280, height: 1800 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/display`);
  await dashboard.getByRole("button", { name: "Search everything" }).and(dashboard.locator(".settings-rail-search")).click();
  const palette = dashboard.getByRole("dialog", { name: "Search everything" });
  await palette.getByRole("combobox", { name: "Search everything" }).fill("Auto-complete tasks");
  await palette.getByRole("option", { name: /^Auto-complete tasks, setting$/ }).click();
  await expect(palette).toBeHidden();
  await expect(dashboard).toHaveURL(/#\/settings\/shipping$/);

  const controls = dashboard.locator(".sc-controls");
  const card = controls.locator('[data-anchor="shipping/auto-complete"]');
  await expect(card).toHaveClass(/settings-flash/);
  await expect(card.getByRole("heading", { name: "Auto-complete tasks" })).toBeInViewport();
  const headings = controls.getByRole("heading", { level: 3 });
  await expect(headings).toHaveText([
    "Auto-complete tasks",
    "YOLO mode",
    "May merge in",
    "Stacked pull requests",
    "Follow up on CodeRabbit comments",
  ]);
  const autoComplete = card.getByRole("checkbox", { name: "Auto-complete tasks" });
  await expect(autoComplete).toBeEnabled();
  await expect(autoComplete).not.toBeChecked();
  await expect(dashboard.getByText("Completed tasks with owned worktrees always close their sessions", { exact: false })).toBeVisible();
  await expect(controls.getByText("Keep the assigned agent available with its checkout and conversation context.")).toBeVisible();
  await capture(dashboard, "shipping-return-policy");

  const saved = dashboard.waitForResponse((response) =>
    response.url().endsWith("/api/shipping/config") && response.request().method() === "PUT",
  );
  await autoComplete.press("Space");
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({ closeSessionAfterMerge: true, autoMerge: false });
  await dashboard.reload();
  await expect(autoComplete).toBeChecked();
});

for (const action of ["Complete", "Kill"] as const) {
  test(`${action} hands back an eligible clean quarantined task checkout after departure`, async ({ dashboard, daemon }) => {
    test.setTimeout(180_000);
    const task = await dispatch(dashboard, daemon, `Quarantine a native slot before ${action}`);
    const path = task.worktreePath!;
    withDaemonDb(daemon, (db) => {
      expect(db.prepare(`UPDATE worktree_slots SET state = 'quarantined', version = version + 1,
        quarantine_category = 'state', quarantine_reason = 'fixture', quarantined_at = ?
        WHERE path = ? AND state = 'leased' AND active_lease_id = ?`)
        .run(Date.now(), path, task.worktreeLeaseId).changes).toBe(1);
    });
    await dashboard.locator(".console-detail").getByRole("button", { name: action.toLowerCase(), exact: true }).click();
    const dialog = dashboard.getByRole("dialog", { name: action === "Complete" ? "Complete task and close session" : "Kill session" });
    await expectContentClearsBorder(dialog);
    await expect(dialog).toContainText("can be removed or returned to the pool");
    await expect(dialog).toContainText("Slots with local work stay in place.");
    await capture(dashboard, `quarantine-${action.toLowerCase()}`);
    await dialog.getByRole("button", { name: action === "Complete" ? "Complete & close" : "Kill", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(() => taskFor(daemon, task.intent), { timeout: 90_000 }).toMatchObject({
      status: action === "Complete" ? "done" : "failed", worktreePath: null, worktreeLeaseId: null,
    });
    await expect.poll(() => {
      const state = slotState(daemon, path);
      return state === "available" ? existsSync(path) : state === undefined && !existsSync(path);
    }).toBe(true);
  });
}

test("Complete retains a dirty quarantined checkout identified only by release history", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const task = await dispatch(dashboard, daemon, "Complete a task whose quarantined checkout was released");
  const path = task.worktreePath!;
  // Load the real dashboard and daemon from the same post-release state. No live
  // registry or browser snapshot should still carry the original checkout reference.
  await daemon.shutdown();
  withDaemonDb(daemon, db => {
    db.exec("BEGIN IMMEDIATE");
    expect(db.prepare(`UPDATE worktree_slots SET state = 'quarantined', version = version + 1,
      quarantine_category = 'state', quarantine_reason = 'fixture', quarantined_at = ?,
      last_released_owner_kind = active_owner_kind, last_released_owner_key = active_owner_key,
      last_released_lease_id = active_lease_id, released_task_dispatch = task_claim_dispatch,
      active_lease_id = NULL, active_owner_key = NULL, active_owner_kind = NULL, leased_at = NULL
      WHERE path = ? AND state = 'leased' AND active_lease_id = ?
        AND task_claim_lease_id = active_lease_id AND task_claim_dispatch = (SELECT dispatched_at FROM tasks WHERE id = ?)`).run(Date.now(), path, task.worktreeLeaseId, task.id).changes).toBe(1);
    expect(db.prepare(`UPDATE tasks SET worktree_path = NULL, worktree_lease_id = NULL, provider = NULL,
      base_sha = NULL, branch = NULL WHERE id = ? AND worktree_lease_id = ?`).run(task.id, task.worktreeLeaseId).changes).toBe(1);
    db.exec("COMMIT");
  });
  writeFileSync(join(path, "local-work.txt"), "local work after release");
  await daemon.restart();
  await dashboard.reload();
  await expect.poll(() => taskFor(daemon, task.intent)).toMatchObject({
    status: "running", worktreePath: null, worktreeLeaseId: null, extraRepos: [],
  });
  const row = dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
  await row.click();
  await dashboard.locator(".console-detail").getByRole("button", { name: /^complete$/i }).click({ timeout: 20_000 });
  const dialog = dashboard.getByRole("dialog", { name: "Complete task and close session" });
  await expectContentClearsBorder(dialog);
  await expect(dialog).toContainText("Slots with local work stay in place.");
  await expect(dialog).not.toContainText("Other task-owned worktrees follow retention");
  expect(readFileSync(join(path, "local-work.txt"), "utf8")).toBe("local work after release");
  await capture(dashboard, "retained-dirty-released-checkout");
  await dialog.getByRole("button", { name: "Complete & close" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => taskFor(daemon, task.intent)).toMatchObject({ status: "done" });
  await expect(row).toHaveCount(0);
  expect(slotState(daemon, path)).toBe("quarantined");
  expect(readFileSync(join(path, "local-work.txt"), "utf8")).toBe("local work after release");
});
