import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { hasTmux, paneSession, PANE_AGENT_DAEMON, startPaneAgent } from "../fixtures/pane-agent.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";

test.beforeEach(async ({ daemon }) => {
  await setFeatureFlag(daemon.baseURL, "worktrees-split-view", false);
});

/**
 * The configured task worktree retention window through a real native checkout.
 *
 * The contract a person actually experiences is a pair, and neither half means much without
 * the other:
 *
 *  - **Work you did resets the clock.** A local commit nobody pushed is still work. The
 *    checkout stays, and the manual **Clean up** control stays with it.
 *  - **A clean, published checkout is eventually taken back.** No confirmation or click is
 *    needed. The cleanup control disappears, and the native slot is available for dispatch.
 *
 * Everything here is real: a real native worktree from the daemon's own pool, a real git
 * commit made in it, the real observation pass, the real claim, and the real provider-aware
 * teardown. Two things are staged, both while the daemon is STOPPED and both only because a
 * browser test cannot wait a week: the ledger's own timestamps are moved backwards, and the
 * daemon is restarted so its observation pass runs now rather than on its six-hour cadence.
 * Moving a stored timestamp is a fixture technique - there is deliberately no production
 * setting to advance time or switch retention off. The exhaustive staged/unstaged/untracked/ignored fingerprint matrix lives in the
 * `node:test` suite, where a case costs milliseconds.
 *
 * Agent binaries are faked by `e2e/fixtures/fake-agents.ts`, as everywhere in this suite.
 */

const EVIDENCE = artifactsDir("task-worktree-retention");
const INTENT = "Leave a native checkout behind for the retention clock";
const REUSE_INTENT = "Reuse the slot automatic cleanup released";
const DAY_MS = 24 * 60 * 60 * 1000;

interface TaskSnapshot {
  id: string;
  title: string;
  intent: string;
  status: string;
  sessionId: string | null;
  worktreePath: string | null;
  worktreeLeaseId: string | null;
}

async function taskFor(daemon: DaemonHandle, intent: string): Promise<TaskSnapshot | undefined> {
  const response = await fetch(`${daemon.baseURL}/api/tasks`);
  if (!response.ok) return undefined;
  return ((await response.json()) as TaskSnapshot[]).find((task) => task.intent === intent);
}

function retentionRow(daemon: DaemonHandle, taskId: string): {
  fingerprint: string;
  cleanupDueAt: number;
  unownedSince: number | null;
  lastError: string | null;
} | undefined {
  return withDaemonDb(daemon, (db) =>
    db.prepare(
      `SELECT fingerprint, cleanup_due_at AS cleanupDueAt, unowned_since AS unownedSince,
              last_error AS lastError
         FROM task_worktree_retention WHERE task_id = ?`,
    ).get(taskId) as {
      fingerprint: string;
      cleanupDueAt: number;
      unownedSince: number | null;
      lastError: string | null;
    } | undefined);
}

function slotState(daemon: DaemonHandle, path: string): string | undefined {
  return withDaemonDb(daemon, (db) =>
    (db.prepare(`SELECT state FROM worktree_slots WHERE path = ?`).get(path) as
      | { state: string }
      | undefined)?.state);
}

/** Move a task's whole retention window back, so its deadline is already behind us. */
function ageRetention(daemon: DaemonHandle, taskId: string, days: number): void {
  withDaemonDb(daemon, (db) => {
    const shift = days * DAY_MS;
    const changed = db.prepare(
      `UPDATE task_worktree_retention
         SET last_changed_at = last_changed_at - ?, cleanup_due_at = cleanup_due_at - ?,
             observed_at = observed_at - ?, unowned_since = unowned_since - ?
       WHERE task_id = ?`,
    ).run(shift, shift, shift, shift, taskId).changes;
    expect(Number(changed), "no retention row to age").toBe(1);
  });
}

/** A local commit in the task's own checkout that nobody has pushed anywhere. */
function commitLocally(worktree: string): void {
  const git = (...args: string[]): void => {
    execFileSync("git", ["-C", worktree, ...args], {
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "e2e",
        GIT_AUTHOR_EMAIL: "e2e@example.com",
        GIT_COMMITTER_NAME: "e2e",
        GIT_COMMITTER_EMAIL: "e2e@example.com",
      },
    });
  };
  writeFileSync(join(worktree, "unpushed-note.md"), "# work in progress\n");
  git("add", "-A");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "commit", "-qm", "local work nobody pushed");
}

async function dispatch(page: Page, daemon: DaemonHandle, intent: string): Promise<void> {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

/**
 * Open the Sitrep panel and hand back its dialog.
 *
 * The chord is fleet-scoped and bound by the mounted app, so a press that arrives while the
 * page is still coming up is dropped in silence - and both of this spec's presses follow a
 * reload, which is exactly that window. Waiting for a mounted control first is necessary and
 * not sufficient: the binding and the first paint are not the same instant. So re-press until
 * the panel is actually up, rather than assert that one press must have been heard.
 */
async function openSitrep(page: Page) {
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible({ timeout: 60_000 });
  await expect(async () => {
    await page.keyboard.press("Shift+P");
    await expect(page.getByRole("dialog", { name: "Sitrep" })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
  return page.getByRole("dialog", { name: "Sitrep" });
}

test("an edited checkout postpones automatic cleanup and is reclaimed once published and due", async ({
  dashboard,
  daemon,
}) => {
  // A stored 30-day window, longer than the 7-day default, so the edit below shortens it and
  // exercises the branch that keeps a deadline at least one observe interval away.
  const stored = await fetch(`${daemon.baseURL}/api/worktrees/config`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskRetentionDays: 30 }),
  });
  expect(stored.ok, await stored.text()).toBe(true);
  await dispatch(dashboard, daemon, INTENT);
  // Every wait here is on real server work - provisioning a checkout, settling a killed
  // session, a restart's first retention pass - so each names a timeout instead of taking
  // Playwright's 5 s default. Under a loaded suite that default is a coin flip, not a bound.
  await expect.poll(() => taskFor(daemon, INTENT), { timeout: 60_000 }).toMatchObject({
    status: "running",
    worktreeLeaseId: expect.any(String),
  });
  const dispatched = (await taskFor(daemon, INTENT))!;
  const worktree = dispatched.worktreePath!;
  expect(worktree).toContain(join(daemon.home, "worktree-pools"));

  writeFileSync(join(worktree, "retained-notes.md"), "Local work must survive Kill.\n");

  // The agent goes away without recording an outcome, which is the ordinary way a task ends
  // up holding a checkout nobody has decided about. Its tree is KEPT - that is the existing
  // contract, and retention is what eventually bounds it.
  await dashboard
    .getByRole("navigation", { name: "Sessions" })
    .locator("button.rail-row", { hasText: dispatched.title })
    .click();
  await dashboard.locator(".console-detail").getByRole("button", { name: /kill$/i }).click();
  const kill = dashboard.getByRole("dialog", { name: "Kill session" });
  await expect(kill).toContainText("configured retention window");
  await kill.getByRole("button", { name: "Kill" }).click();
  await expect(kill).toBeHidden();
  await expect.poll(() => taskFor(daemon, INTENT), { timeout: 60_000 }).toMatchObject({
    status: "failed",
    worktreePath: worktree,
  });

  // A restart is the honest way to make the daemon observe now rather than on its own slow
  // cadence - and it also proves the thing that used to happen here instead: a restart no
  // longer frees a dead agent's checkout on the spot.
  await daemon.crash();
  await daemon.restart();
  await expect
    .poll(() => retentionRow(daemon, dispatched.id)?.unownedSince, { timeout: 60_000 })
    .toEqual(expect.any(Number));
  const seeded = retentionRow(daemon, dispatched.id)!;
  expect((await taskFor(daemon, INTENT))?.worktreePath, "a restart kept the checkout").toBe(worktree);

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const retention = dashboard.getByRole("region", { name: "Task worktree retention" });
  const days = retention.getByRole("spinbutton", { name: "Retention window (days)" });
  // The stored window, not the 7-day default, sets the seeded deadline.
  await expect(days).toHaveValue("30");
  expect(seeded.cleanupDueAt).toBe(seeded.unownedSince! + 30 * DAY_MS);
  await expect(days).toHaveAccessibleDescription(/rechecks ownership, Git activity and process use/);
  await expect(retention).toContainText("Lengthening recomputes unclaimed deadlines but keeps a later grace deadline unchanged.");
  await expect(retention).toContainText("Allowed: 1-90 days");
  await days.fill("0");
  await expect(retention.getByRole("button", { name: "Save retention" })).toBeDisabled();
  await days.fill("1.5");
  await expect(retention.getByRole("button", { name: "Save retention" })).toBeDisabled();
  await days.fill("3");
  await expect(retention.getByRole("button", { name: "Save retention" })).toBeEnabled();
  await days.fill("91");
  await expect(retention.getByRole("button", { name: "Save retention" })).toBeDisabled();
  await days.fill("14");
  await expect(retention.getByRole("button", { name: "Save retention" })).toBeVisible();
  await expect(retention.getByRole("button", { name: "Save retention" })).toHaveAccessibleDescription(
    "Save the retention window; deadlines update on the next successful observation without deleting worktrees immediately",
  );
  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await retention.scrollIntoViewIfNeeded();
    await retention.screenshot({ path: join(EVIDENCE, "retention-grace-copy.png"), animations: "disabled" });
    await dashboard.screenshot({ path: join(EVIDENCE, "retention-edit.png"), fullPage: true, animations: "disabled" });
  }
  const saved = dashboard.waitForResponse((response) => response.request().method() === "PUT" && response.url().includes("/worktrees/config"));
  await retention.getByRole("button", { name: "Save retention" }).click();
  expect((await saved).ok()).toBe(true);
  expect(retentionRow(daemon, dispatched.id)!.cleanupDueAt).toBe(seeded.cleanupDueAt);
  expect((await taskFor(daemon, INTENT))?.worktreePath).toBe(worktree);
  await daemon.crash();
  await daemon.restart();
  await expect.poll(() => retentionRow(daemon, dispatched.id)?.cleanupDueAt, { timeout: 60_000 })
    .toBe(seeded.cleanupDueAt - 16 * DAY_MS);
  await dashboard.reload();
  await expect(days).toHaveValue("14");
  await expect(retention.getByRole("button", { name: "Save retention" })).toBeDisabled();
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  await expect(pool.locator("time")).toHaveAttribute("datetime", new Date(seeded.cleanupDueAt - 16 * DAY_MS).toISOString());
  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await retention.scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: join(EVIDENCE, "retention-setting.png"), fullPage: true, animations: "disabled" });
    await pool.scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: join(EVIDENCE, "retention-deadline.png"), fullPage: true, animations: "disabled" });
  }
  await dashboard.goto(daemon.baseURL);

  // --- half one: work you did resets the clock ---
  //
  // The deadline is moved past, and a local commit that was never pushed is made in the tree
  // while the daemon is down. The next observation must see the change, not the deadline.
  await daemon.crash();
  commitLocally(worktree);
  ageRetention(daemon, dispatched.id, 31);
  await daemon.restart();

  await expect
    .poll(() => retentionRow(daemon, dispatched.id)?.fingerprint, { timeout: 60_000 })
    .not.toBe(seeded.fingerprint);
  const postponed = retentionRow(daemon, dispatched.id)!;
  expect(postponed.cleanupDueAt).toBeGreaterThan(Date.now());
  expect((await taskFor(daemon, INTENT))?.worktreePath, "unpushed work was not discarded").toBe(
    worktree,
  );
  expect(slotState(daemon, worktree)).toBe("leased");

  // And the manual control is exactly where it was, for the whole of the new window.
  await dashboard.reload();
  const sitrep = await openSitrep(dashboard);
  const row = sitrep.locator(".report-row", { hasText: dispatched.title });
  const cleanup = row.getByRole("button", { name: "Clean up" });
  await expect(cleanup).toBeVisible();
  await expect(cleanup).toHaveAccessibleDescription(/configured retention window/);

  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await dashboard.screenshot({ path: join(EVIDENCE, "retention-postponed.png"), fullPage: true });
  }

  // --- half two: a clean, published checkout is taken back, with no click ---
  //
  // Publish the observed commit to the fixture's local origin. The daemon must be able
  // to verify publication before it returns the checkout after the renewed deadline.
  await dashboard.keyboard.press("Escape");
  await daemon.crash();
  execFileSync("git", ["-C", worktree, "push", "origin", "HEAD:refs/heads/e2e-published-retention"], { stdio: "pipe" });
  ageRetention(daemon, dispatched.id, 15);
  await daemon.restart();

  await expect.poll(async () => ({
    task: await taskFor(daemon, INTENT),
    retentionBlocker: retentionRow(daemon, dispatched.id)?.lastError ?? null,
  }), { timeout: 60_000 }).toMatchObject({
    task: { status: "failed", worktreePath: null, worktreeLeaseId: null },
    retentionBlocker: null,
  });
  expect(retentionRow(daemon, dispatched.id), "the clock is dropped with the tree").toBeUndefined();
  expect(slotState(daemon, worktree)).toBe("available");

  await dashboard.reload();
  const settled = await openSitrep(dashboard);
  const settledRow = settled.locator(".report-row", { hasText: dispatched.title });
  await expect(settledRow).toContainText("failed");
  await expect(settledRow.getByRole("button", { name: "Clean up" })).toHaveCount(0);

  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await dashboard.screenshot({ path: join(EVIDENCE, "retention-reclaimed.png"), fullPage: true });
  }
  await dashboard.keyboard.press("Escape");

  // The slot is genuinely back in the pool, not merely unrecorded.
  await dispatch(dashboard, daemon, REUSE_INTENT);
  await expect
    .poll(() => taskFor(daemon, REUSE_INTENT), { timeout: 60_000 })
    .toMatchObject({ status: "running" });
  expect((await taskFor(daemon, REUSE_INTENT))?.worktreePath).toBe(worktree);
});

test.describe("retention deadline in Worktrees", () => {
  test.use(PANE_AGENT_DAEMON);
  test.skip(!hasTmux(), "the returning fixture session needs tmux discovery");

  test("a returning session clears the displayed deadline until verified departure", async ({ dashboard, daemon }) => {
    const intent = "Retain this checkout for a returning session";
    await dispatch(dashboard, daemon, intent);
    await expect.poll(() => taskFor(daemon, intent), { timeout: 60_000 }).toMatchObject({
      status: "running", sessionId: expect.any(String), worktreePath: expect.any(String),
    });
    const task = (await taskFor(daemon, intent))!;
    const worktree = task.worktreePath!;
    // A clean, published slot is returned to the pool early once departure is verified, which
    // would take the restored deadline with it; untracked work keeps the slot on its window.
    writeFileSync(join(worktree, "returning-session-notes.md"), "Local work keeps the slot leased.\n");
    const stopped = await dashboard.request.post(`${daemon.baseURL}/api/sessions/${encodeURIComponent(task.sessionId!)}/kill`);
    expect(stopped.ok()).toBe(true);
    await expect.poll(() => taskFor(daemon, intent), { timeout: 60_000 }).toMatchObject({
      status: "failed", worktreePath: worktree,
    });
    await daemon.crash();
    await daemon.restart();
    await expect.poll(() => retentionRow(daemon, task.id)?.unownedSince, { timeout: 60_000 }).toEqual(expect.any(Number));

    await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
    const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
    const disclosure = pool.getByRole("button", { name: /demo-repo/ });
    if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
    const slot = pool.getByRole("article").filter({ hasText: worktree });
    const deadline = slot.locator("time");
    await expect(deadline).toBeVisible({ timeout: 60_000 });
    const initial = Date.parse((await deadline.getAttribute("datetime"))!);

    const returning = startPaneAgent(daemon, { cwd: worktree, prefix: "mc-e2e-retention" });
    let sessionId: string;
    try {
      sessionId = await paneSession(daemon, returning);
      const refreshed = dashboard.waitForResponse((response) =>
        response.request().method() === "GET" && new URL(response.url()).pathname === "/api/worktrees");
      await dashboard.getByRole("button", { name: "Refresh", exact: true }).click();
      expect((await refreshed).ok()).toBe(true);
      await expect(slot).toBeVisible();
      await expect(slot).toContainText(task.title);
      await expect(deadline).toHaveCount(0);
      if (process.env.MC_E2E_EVIDENCE === "1") {
        mkdirSync(EVIDENCE, { recursive: true });
        await slot.screenshot({ path: join(EVIDENCE, "deadline-cleared.png"), animations: "disabled" });
      }
    } finally {
      returning.cleanup();
    }
    await expect.poll(async () => {
      const response = await fetch(`${daemon.baseURL}/api/sessions`);
      return ((await response.json()) as Array<{ id: string }>).some((session) => session.id === sessionId);
    }, { timeout: 30_000 }).toBe(false);

    // The restart starts an ordinary observation without waiting for its six-hour cadence.
    await daemon.crash();
    await daemon.restart();
    await expect.poll(() => retentionRow(daemon, task.id)?.cleanupDueAt ?? 0, { timeout: 60_000 }).toBeGreaterThan(initial);
    await dashboard.reload();
    if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
    await expect(deadline).toBeVisible({ timeout: 60_000 });
    expect(Date.parse((await deadline.getAttribute("datetime"))!)).toBeGreaterThan(initial);
    if (process.env.MC_E2E_EVIDENCE === "1") {
      await slot.screenshot({ path: join(EVIDENCE, "deadline-restored.png"), animations: "disabled" });
    }
  });
});

test("a retention window under seven days can be saved and is read back", async ({ dashboard, daemon }) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const retention = dashboard.getByRole("region", { name: "Task worktree retention" });
  const days = retention.getByRole("spinbutton", { name: "Retention window (days)" });
  const save = retention.getByRole("button", { name: "Save retention" });
  await expect(days).toHaveValue("7");
  await days.fill("0");
  await expect(save).toBeDisabled();
  await days.fill("2.5");
  await expect(save).toBeDisabled();
  await days.fill("3");
  await expect(save).toBeEnabled();
  const saved = dashboard.waitForResponse((r) => r.request().method() === "PUT" && r.url().includes("/worktrees/config"));
  await save.click();
  expect((await saved).ok()).toBe(true);
  const config = await (await fetch(`${daemon.baseURL}/api/worktrees/config`)).json();
  expect(JSON.stringify(config)).toContain('"taskRetentionDays":3');
  await dashboard.reload();
  await expect(days).toHaveValue("3");
  await expect(save).toBeDisabled();
  await expect(retention).toContainText("Allowed: 1-90 days");
  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await retention.scrollIntoViewIfNeeded();
    await retention.screenshot({ path: join(EVIDENCE, "retention-3-days.png"), animations: "disabled" });
  }
});

test("matching day counts across retention, recovery diffs, and automatic cleanup render each section once across re-renders", async ({ dashboard, daemon }) => {
  for (const id of ["automatic-worktree-cleanup", "managed-session-completion"]) {
    expect((await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
      data: { kind: "flag", id, enabled: true },
    })).ok()).toBe(true);
  }

  await dashboard.setViewportSize({ width: 1280, height: 1400 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);

  const retention = dashboard.getByRole("region", { name: "Task worktree retention" });
  const recovery = dashboard.getByRole("region", { name: "Recovery diffs" });
  const cleanup = dashboard.getByRole("region", { name: "Automatic cleanup" });

  await expect(retention).toHaveCount(1);
  await expect(recovery).toHaveCount(1);
  await expect(cleanup).toHaveCount(1);

  const retentionInput = retention.getByRole("spinbutton", { name: "Retention window (days)" });
  const recoveryInput = recovery.getByRole("spinbutton", { name: "Recovery diff retention (days)" });
  const holdInput = cleanup.getByRole("spinbutton", { name: "Keep removed leftovers (days)" });

  await expect(retentionInput).toHaveValue("7");
  await expect(recoveryInput).toHaveValue("14");
  await expect(holdInput).toHaveValue("3");

  // Match Automatic cleanup's 3-day default on both retention windows, then trigger several
  // re-renders through ordinary refreshes. Colliding numeric keys on sibling sections caused
  // React to orphan and re-insert earlier sections on every render.
  await retentionInput.fill("3");
  const savedRetention = dashboard.waitForResponse((r) => r.request().method() === "PUT" && r.url().includes("/worktrees/config"));
  await retention.getByRole("button", { name: "Save retention" }).click();
  expect((await savedRetention).ok()).toBe(true);

  await recoveryInput.fill("3");
  const savedRecovery = dashboard.waitForResponse((r) => r.request().method() === "PUT" && r.url().includes("/worktrees/config"));
  await recovery.getByRole("button", { name: "Save recovery retention" }).click();
  expect((await savedRecovery).ok()).toBe(true);

  const refreshButton = dashboard.getByRole("button", { name: "Refresh", exact: true });
  for (let i = 0; i < 4; i += 1) {
    const refreshed = dashboard.waitForResponse((r) =>
      r.request().method() === "GET" && new URL(r.url()).pathname === "/api/worktrees");
    await refreshButton.click();
    expect((await refreshed).ok()).toBe(true);
  }

  await expect(retention).toHaveCount(1);
  await expect(recovery).toHaveCount(1);
  await expect(cleanup).toHaveCount(1);
  await expect(retentionInput).toHaveValue("3");
  await expect(recoveryInput).toHaveValue("3");
  await expect(holdInput).toHaveValue("3");

  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await retention.scrollIntoViewIfNeeded();
    await dashboard.screenshot({ path: join(EVIDENCE, "retention-no-duplicate.png"), animations: "disabled" });
  }

  // Unsaved edits must survive a refresh when the saved server values have not changed.
  await retentionInput.fill("11");
  await recoveryInput.fill("22");
  await holdInput.fill("9");
  const unchangedRefresh = dashboard.waitForResponse((r) =>
    r.request().method() === "GET" && new URL(r.url()).pathname === "/api/worktrees");
  await refreshButton.click();
  expect((await unchangedRefresh).ok()).toBe(true);

  await expect(retention).toHaveCount(1);
  await expect(recovery).toHaveCount(1);
  await expect(cleanup).toHaveCount(1);
  await expect(retentionInput).toHaveValue("11");
  await expect(recoveryInput).toHaveValue("22");
  await expect(holdInput).toHaveValue("9");

  // External updates to another shared day count still sync every draft input cleanly without
  // duplicating any sibling section.
  expect((await dashboard.request.put(`${daemon.baseURL}/api/worktrees/config`, {
    data: { taskRetentionDays: 5, recoveryDiffRetentionDays: 5, automaticCleanup: { holdDays: 5 } },
  })).ok()).toBe(true);
  const synced = dashboard.waitForResponse((r) =>
    r.request().method() === "GET" && new URL(r.url()).pathname === "/api/worktrees");
  await refreshButton.click();
  expect((await synced).ok()).toBe(true);

  await expect(retention).toHaveCount(1);
  await expect(recovery).toHaveCount(1);
  await expect(cleanup).toHaveCount(1);
  await expect(retentionInput).toHaveValue("5");
  await expect(recoveryInput).toHaveValue("5");
  await expect(holdInput).toHaveValue("5");

  // With only Automatic cleanup enabled (the exact two-section layout where matching 3-day
  // values collide), Task worktree retention still stays rendered once across refreshes.
  expect((await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "managed-session-completion", enabled: false },
  })).ok()).toBe(true);
  await expect(recovery).toHaveCount(0);
  for (let i = 0; i < 3; i += 1) {
    const refreshed = dashboard.waitForResponse((r) =>
      r.request().method() === "GET" && new URL(r.url()).pathname === "/api/worktrees");
    await refreshButton.click();
    expect((await refreshed).ok()).toBe(true);
  }
  await expect(retention).toHaveCount(1);
  await expect(cleanup).toHaveCount(1);
  await expect(retentionInput).toHaveValue("5");
  await expect(holdInput).toHaveValue("5");
});
