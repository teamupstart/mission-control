import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page, Route } from "@playwright/test";
import type { ServerEvent } from "../../src/shared/types.ts";
import {
  CleanupHistory, CleanupReceipt, CleanupReview, WORKTREE_CLEANUP_HISTORY_PAGE_SIZE, WORKTREE_CLEANUP_ISSUE_LIMIT, type RecoveryIssue,
} from "../../src/shared/worktree-automatic-cleanup.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { dispatch } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";

test.beforeEach(async ({ daemon }) => {
  await setFeatureFlag(daemon.baseURL, "worktrees-split-view", false);
});

const EVIDENCE = artifactsDir("inbox-worktree-cleanup");
const SWEEP_MS = 150_000;
/** A batch deletes one worktree at a time, each with its own Git and process checks, so a busy
 * machine can take well over a minute for three. */
const DELETE_MS = 150_000;

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/inbox-worktree-cleanup/${name}.png`);
}

/** Dismiss from a cleanup menu: the card's, the selection's or one case's. */
async function dismissFrom(trigger: Locator, choice = "Until something changes"): Promise<void> {
  await trigger.click();
  await trigger.page().getByRole("menuitem", { name: choice, exact: true }).click();
}

const cardDismiss = (card: Locator) => card.getByRole("button", { name: "Dismiss Worktree cleanup from the inbox" });

/** Check everything the card lists, the way an operator does: tick all, then check the selection. */
async function checkEverything(card: Locator): Promise<void> {
  await card.getByRole("button", { name: /^Select all/ }).click();
  await card.getByRole("button", { name: /^Check selected/ }).click();
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "e2e",
      GIT_AUTHOR_EMAIL: "e2e@example.com",
      GIT_COMMITTER_NAME: "e2e",
      GIT_COMMITTER_EMAIL: "e2e@example.com",
    },
  }).toString().trim();
}

function settle(path: string): void {
  const hourAgo = Date.now() / 1000 - 3600;
  utimesSync(path, hourAgo, hourAgo);
}

test("live worktree cleanup inbox card triages, answers questions read-only, cleans up, toggles category, and auto-withdraws", async ({ dashboard, daemon }) => {
  test.setTimeout(6 * 60_000);

  // Ensure inbox-title-bar is on (fixture seeds it off for legacy topbar specs) so both the
  // title-bar Inbox mark and Settings > Inbox category toggles are active.
  expect((await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "inbox-title-bar", enabled: true },
  })).ok()).toBe(true);

  // 1. Register daemon.repo in the native pool and acquire one slot to stand in for a running task's quarantined slot.
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "inbox cleanup fixture" },
  });
  expect(acquired.status()).toBe(201);
  const lease = (await acquired.json()) as { leaseId: string; path: string };

  // 2. Create real worktrees on disk across four distinct operator-blocking classes.
  const tasksRoot = join(daemon.home, "worktrees");
  mkdirSync(tasksRoot, { recursive: true });

  // (a) Completed task checkout with untracked notes.md + unpushed commit.
  const completedWt = join(tasksRoot, "task-done-dirty");
  git(daemon.repo, "worktree", "add", "-b", "feat/billing-hooks", completedWt);
  writeFileSync(join(completedWt, "billing.ts"), "export const webhook = true;\n");
  git(completedWt, "add", "billing.ts");
  git(completedWt, "commit", "-qm", "WIP billing retry");
  writeFileSync(join(completedWt, "notes.md"), "scratch notes for billing webhook\n");
  settle(completedWt);

  // (b) Ownerless leftover (unregistered orphan) holding uncommitted local files.
  const orphanWt = join(tasksRoot, "orphan-local");
  git(daemon.repo, "worktree", "add", "--detach", orphanWt);
  rmSync(join(git(daemon.repo, "rev-parse", "--absolute-git-dir"), "worktrees", "orphan-local"), {
    recursive: true,
    force: true,
  });
  writeFileSync(join(orphanWt, "draft-local.txt"), "unfinished orphan note\n");
  settle(orphanWt);

  // (c) Ownerless registered leftover with an unpushed local commit.
  const registeredWt = join(tasksRoot, "registered-dirty");
  git(daemon.repo, "worktree", "add", "-b", "feat/stale-check", registeredWt);
  writeFileSync(join(registeredWt, "local-check.txt"), "local commit content\n");
  git(registeredWt, "add", "local-check.txt");
  git(registeredWt, "commit", "-qm", "local checkpoint");
  settle(registeredWt);

  // (d) Unknown-repository folder pointing to a git repo outside Mission Control's workspace.
  const foreignRepo = join(daemon.home, "foreign-repo");
  mkdirSync(foreignRepo, { recursive: true });
  git(foreignRepo, "init", "-q");
  writeFileSync(join(foreignRepo, "README.md"), "# foreign\n");
  git(foreignRepo, "add", "README.md");
  git(foreignRepo, "commit", "-qm", "initial foreign commit");
  const unknownWt = join(tasksRoot, "mystery-folder");
  git(foreignRepo, "worktree", "add", "--detach", unknownWt);
  writeFileSync(join(unknownWt, "scratch.txt"), "unknown repo scratch file\n");
  // Remove the foreign clone so mystery-folder's .git link dangles to an unknown repository.
  rmSync(foreignRepo, { recursive: true, force: true });
  settle(unknownWt);

  // 3. Seed legacy unread static notice + an unrelated unread report + completed/active task rows before restart.
  const now = Date.now();
  const past = now - 40 * 24 * 60 * 60 * 1000;
  await daemon.shutdown();
  const slotId = withDaemonDb(daemon, (db) => {
    // Legacy static notice that startup must mark read automatically so it never duplicates the live card.
    db.prepare(
      `INSERT INTO reports (
         id, session_id, task_id, repository, author_key, author_name, author_resident_profile_id,
         title, body, url, document_name, document_kind, root_id, version, superseded_by,
         created_at, root_created_at, opened_at, read_at, read_by, follow_up_task_id,
         announced_as, announced_at, published_archive_key
       ) VALUES (?, ?, NULL, NULL, ?, ?, NULL, ?, ?, NULL, NULL, NULL, ?, 1, NULL, ?, ?, NULL, NULL, NULL, NULL, 'back', ?, NULL)`,
    ).run(
      "r-legacy-cleanup",
      "mission-control:notice",
      "mission-control",
      "Mission Control",
      "Worktree cleanup needs you",
      "- 2 x checkout has uncommitted changes",
      "r-legacy-cleanup",
      now - 60_000,
      now - 60_000,
      now - 60_000,
    );

    // Unrelated unread report so InboxSplitView has a second item to advance to when a question is asked.
    db.prepare(
      `INSERT INTO reports (
         id, session_id, task_id, repository, author_key, author_name, author_resident_profile_id,
         title, body, url, document_name, document_kind, root_id, version, superseded_by,
         created_at, root_created_at, opened_at, read_at, read_by, follow_up_task_id,
         announced_as, announced_at, published_archive_key
       ) VALUES (?, ?, NULL, ?, ?, ?, NULL, ?, ?, NULL, NULL, NULL, ?, 1, NULL, ?, ?, NULL, NULL, NULL, NULL, 'back', ?, NULL)`,
    ).run(
      "r-sibling-report",
      "sess-report-author",
      daemon.repo,
      "session:sess-report-author",
      "Release Bot",
      "Nightly build summary",
      "All checks completed cleanly.",
      "r-sibling-report",
      now - 30_000,
      now - 30_000,
      now - 30_000,
    );

    // Completed task owning completedWt.
    db.prepare(
      `INSERT INTO tasks (
         id, title, intent, kind, agent, repo_root, worktree_path, branch, provider,
         status, created_at, updated_at, completed_at
       ) VALUES (?, ?, ?, 'ship', 'claude', ?, ?, 'feat/billing-hooks', 'git', 'done', ?, ?, ?)`,
    ).run("task-done-dirty", "Ship billing webhooks", "Ship billing webhooks", daemon.repo, completedWt, past, past, past);

    // Non-terminal task (backlog) owning the quarantined pool slot (survives restart untouched).
    db.prepare(
      `INSERT INTO tasks (
         id, title, intent, kind, agent, repo_root, worktree_path, branch, provider,
         worktree_lease_id, status, created_at, updated_at
       ) VALUES (?, ?, ?, 'ship', 'claude', ?, ?, 'feat/live-build', 'mission', ?, 'backlog', ?, ?)`,
    ).run("task-active-1", "Investigate live build", "Investigate live build", daemon.repo, lease.path, lease.leaseId, now - 10_000, now - 10_000);

    const slotRow = db
      .prepare("SELECT id FROM worktree_slots WHERE active_lease_id = ?")
      .get(lease.leaseId) as { id: string } | undefined;
    expect(slotRow?.id).toBeTruthy();

    db.prepare(
      `UPDATE worktree_slots
          SET state = 'quarantined',
              quarantine_category = 'state',
              quarantine_reason = 'dirty active checkout',
              quarantined_at = ?,
              active_owner_kind = 'task',
              active_owner_key = 'task-active-1:0',
              active_lease_id = ?
        WHERE id = ?`,
    ).run(now - 5_000, lease.leaseId, slotRow!.id);
    return slotRow!.id;
  });

  // Restart daemon: startup marks legacy "Worktree cleanup needs you" read automatically.
  await daemon.restart();

  // Verify the legacy static notice was marked read on startup (history preserved, not unread).
  const legacyRead = withDaemonDb(daemon, (db) =>
    db.prepare("SELECT read_at AS readAt, read_by AS readBy FROM reports WHERE id = 'r-legacy-cleanup'")
      .get() as { readAt: number | null; readBy: string | null } | undefined,
  );
  expect(legacyRead?.readAt).not.toBeNull();
  expect(legacyRead?.readBy).toBe("mark-read");

  // Wait for the daemon's boot retention observation AND its boot sweep to finish so that
  // task-done-dirty has its real resource generation/fingerprint and the subsequent manual sweep
  // runs fresh instead of joining the in-flight boot sweep.
  await expect
    .poll(
      async () => {
        const hasRow = withDaemonDb(daemon, (db) =>
          Boolean(
            db.prepare("SELECT 1 FROM task_worktree_retention WHERE task_id = 'task-done-dirty'").get(),
          ),
        );
        if (!hasRow) return false;
        const res = await dashboard.request.get(`${daemon.baseURL}/api/worktrees`);
        if (!res.ok()) return false;
        const inv = (await res.json()) as { automaticCleanup?: { running?: boolean; last?: unknown } };
        return inv.automaticCleanup?.running === false && inv.automaticCleanup?.last !== null;
      },
      // The first sweep runs Git over every seeded checkout, which can pass a minute on a busy machine.
      { timeout: 150_000 },
    )
    .toBe(true);

  withDaemonDb(daemon, (db) => {
    db.prepare(
      `UPDATE task_worktree_retention
          SET last_changed_at = ?,
              observed_at = ?,
              cleanup_due_at = ?,
              unowned_since = ?,
              cleanup_state = 'blocked',
              last_error = ?,
              updated_at = ?
        WHERE task_id = 'task-done-dirty'`,
    ).run(
      past,
      now,
      past,
      past,
      "checkout has untracked files and unpushed commits",
      now,
    );
  });

  // 4. Trigger automatic cleanup sweep via production route so WorktreeSweep projects all 5 live issues.
  const sweepRes = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/automatic-cleanup/run`, { data: {} });
  expect(sweepRes.ok()).toBe(true);

  // 5. Open dashboard and verify Inbox badge counts 1 to answer (and 1 unread sibling report, never the retired legacy notice).
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  const inboxMark = dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ });
  await expect(inboxMark).toBeVisible({ timeout: SWEEP_MS });
  await expect(inboxMark).toHaveAccessibleName(/1 unread report|1 item to read/);

  // Open the Attention Inbox and verify the Compact Triage Table.
  await inboxMark.click();
  const inbox = dashboard.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toBeVisible();
  await expect(inbox.getByText("Worktree cleanup needs you")).toHaveCount(0);

  const table = inbox.getByRole("table", { name: "Flagged worktrees" });
  await expect(table).toBeVisible();

  // Completed task is pre-checked; leftover, registered leftover, and unknown repo are unchecked; active task is disabled.
  const completedBox = inbox.getByRole("checkbox", { name: "Select Ship billing webhooks for cleanup" });
  const orphanBox = inbox.getByRole("checkbox", { name: "Select orphan-local for cleanup" });
  const registeredBox = inbox.getByRole("checkbox", { name: "Select registered-dirty for cleanup" });
  const unknownBox = inbox.getByRole("checkbox", { name: "Select mystery-folder for cleanup" });
  const activeBox = inbox.getByRole("checkbox", { name: "Cannot select Investigate live build (Backlog)" });

  await expect(completedBox).toBeChecked();
  await expect(orphanBox).not.toBeChecked();
  await expect(registeredBox).not.toBeChecked();
  await expect(unknownBox).not.toBeChecked();
  await expect(activeBox).toBeDisabled();
  await expect(activeBox).not.toBeChecked();

  // Inline red warning and snapshot-bound counts (4 removable items, excluding active task).
  await expect(inbox.getByRole("note")).toContainText("Immediate permanent removal:");
  await expect(inbox.getByRole("note")).toContainText("4 removable items shown above (skips active tasks)");
  await expect(inbox.getByRole("button", { name: "Clean up selected (1)" })).toBeEnabled();
  await expect(inbox.getByRole("button", { name: "Clean up all flagged (4)" })).toBeEnabled();

  // Expand row details on Ship billing webhooks: shows untracked file, unpushed commit, and worktree path (zero LLM tokens).
  await expect(table.getByRole("rowheader", { name: /^Would lose work/ })).toBeVisible();
  await expect(table.getByRole("rowheader", { name: /^Skipped/ })).toBeVisible();
  const toggle = table.getByRole("button", { name: "Ship billing webhooks", exact: true });
  const completedDetail = table.getByRole("row").filter({ hasText: completedWt });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(completedDetail).toHaveCount(0);
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(completedDetail).toContainText("notes.md");
  await expect(completedDetail).toContainText("WIP billing retry");
  await shoot(dashboard, "01-triage-table");

  // 6. Respond with question: muted while empty, illuminates + binds Cmd+Enter when typed,
  // advances out of To answer while investigating, then resurfaces with answer & saved selections.
  const askButton = inbox.getByRole("button", { name: "Respond with question" });
  await expect(askButton).toBeDisabled();

  // Check orphan-local too so we prove manual checkbox selection survives the Q&A round-trip.
  await orphanBox.check();
  await expect(inbox.getByRole("button", { name: "Clean up selected (2)" })).toBeEnabled();

  // Hold fake Claude while we verify the card left To answer and advanced to the sibling report.
  writeFileSync(join(daemon.recordDir, "worktree-qa-hold"), "hold");
  const questionInput = inbox.getByLabel("Ask a question about these worktrees (optional)");
  // Neither a press in the EMPTY question box nor the typed question below may remove a worktree:
  // the box owns the shortcut, so Clean up selected is never reached from it.
  const cleanupPosts: string[] = [];
  dashboard.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/worktrees\/inbox-cleanup(\?|$)/.test(request.url())) cleanupPosts.push(request.url());
  });
  await questionInput.click();
  await expect(inbox.getByRole("button", { name: "Clean up selected (2)" })).toBeEnabled();
  await test.step("Cmd+Enter in the EMPTY cleanup question box removes nothing (no cleanup request, both worktrees remain)", async () => {
    await dashboard.keyboard.press("ControlOrMeta+Enter");
    await dashboard.waitForTimeout(600);
    expect(cleanupPosts, "an empty question box must not reach Clean up selected").toEqual([]);
    expect(existsSync(completedWt)).toBe(true);
    expect(existsSync(orphanWt)).toBe(true);
  });
  await expect(table).toBeVisible();
  await questionInput.fill("What is in notes.md and scratch.txt?");
  await expect(askButton).toBeEnabled();
  await expect(askButton).toHaveAttribute("data-dialog-default", "true");
  // A typed question owns the shortcut: Clean up selected steps aside while it is typed.
  await expect(inbox.getByRole("button", { name: "Clean up selected (2)" })).not.toHaveAttribute("data-dialog-default", "true");
  await shoot(dashboard, "02-question-illuminated");

  // Submit error paths first through the real card composer before running the real daemon Q&A:
  // 1) HTTP error preserves the typed question and renders role="alert".
  const cardAlert = inbox.getByRole("alert");
  await dashboard.route(
    "**/api/worktrees/inbox-cleanup/question",
    (route) =>
      route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "A worktree inspection is already in flight." }),
      }),
    { times: 1 },
  );
  await askButton.click();
  await expect(cardAlert).toBeVisible();
  await expect(cardAlert).toContainText("A worktree inspection is already in flight.");
  await expect(questionInput).toHaveValue("What is in notes.md and scratch.txt?");

  // 2) Network failure also preserves the typed question and renders role="alert".
  await dashboard.route(
    "**/api/worktrees/inbox-cleanup/question",
    (route) => route.abort("failed"),
    { times: 1 },
  );
  await askButton.click();
  await expect(cardAlert).toBeVisible();
  await expect(cardAlert).not.toContainText("A worktree inspection is already in flight.");
  await expect(questionInput).toHaveValue("What is in notes.md and scratch.txt?");

  // Now submit via Cmd+Enter inside the textarea against the real daemon.
  await test.step("Cmd+Enter in the TYPED cleanup question box submits the question and removes nothing", async () => {
    await questionInput.press("ControlOrMeta+Enter");
    // The typed question was submitted: the card leaves To answer and the inbox advances to the
    // sibling report, and nothing was removed.
    await expect(table).toHaveCount(0);
    await expect(inbox).toContainText("Nightly build summary");
    expect(cleanupPosts).toEqual([]);
    expect(existsSync(completedWt)).toBe(true);
    expect(existsSync(orphanWt)).toBe(true);
  });

  // Wait for the daemon's real read-only Git/FS inspector to reach the fake LLM, then release it.
  await expect
    .poll(() => existsSync(join(daemon.recordDir, "worktree-qa-started")), { timeout: 30_000 })
    .toBe(true);
  writeFileSync(join(daemon.recordDir, "worktree-qa-release"), "release");

  // Card resurfaces in To answer; select it (or it appears in the list) and verify the Q&A banner & preserved selections.
  const resurfacedRow = inbox.getByRole("option").filter({ hasText: "Worktree cleanup" });
  await expect(resurfacedRow).toBeVisible({ timeout: 30_000 });
  await resurfacedRow.click();
  await expect(table).toBeVisible();

  const qaBanner = inbox.getByRole("region", { name: "Requested worktree detail" });
  await expect(qaBanner).toBeVisible();
  await expect(qaBanner).toContainText("What is in notes.md and scratch.txt?");
  await expect(qaBanner).toContainText("Found untracked notes.md in the inspected worktree (read-only preview verified).");
  await expect(qaBanner).toContainText("No files were modified, deleted, or pushed during this read-only inspection.");
  await expect(inbox).toContainText("Updated with your requested detail");

  // Saved checkbox selections restored cleanly (completed + orphan checked; registered + unknown unchecked)
  // and the successful submission cleared both the composer text and the previous error alert.
  await expect(completedBox).toBeChecked();
  await expect(orphanBox).toBeChecked();
  await expect(registeredBox).not.toBeChecked();
  await expect(unknownBox).not.toBeChecked();
  await expect(questionInput).toHaveValue("");
  await expect(cardAlert).toHaveCount(0);
  await shoot(dashboard, "03-qa-resurfaced");

  // Switching away to another inbox row and returning keeps post-answer checkbox edits intact.
  await orphanBox.uncheck();
  await expect(orphanBox).not.toBeChecked();
  await inbox.getByRole("option").filter({ hasText: "Release Bot" }).click();
  await expect(table).toHaveCount(0);
  await resurfacedRow.click();
  await expect(table).toBeVisible();
  await expect(completedBox).toBeChecked();
  await expect(orphanBox).not.toBeChecked();
  await orphanBox.check();
  await expect(inbox.getByRole("button", { name: "Clean up selected (2)" })).toBeEnabled();

  // 7. Drive cleanup failure and partial-failure feedback through the real card button before real cleanup:
  // 1) HTTP error renders role="alert" without removing any rows.
  await dashboard.route(
    "**/api/worktrees/inbox-cleanup",
    (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Worktree daemon is busy." }),
      }),
    { times: 1 },
  );
  await inbox.getByRole("button", { name: "Clean up selected (2)" }).click();
  await expect(cardAlert).toBeVisible();
  await expect(cardAlert).toContainText("Worktree daemon is busy.");

  // A long list of failures scrolls in place instead of growing over the cases.
  await dashboard.route("**/api/worktrees/inbox-cleanup", (route) => route.fulfill({ json: {
    ok: true, cleaned: [], failed: Array.from({ length: 40 }, (_, i) => ({
      id: `busy-${i}`, label: `busy-${i}`, code: "occupied", error: "A terminal session is still inside this worktree.",
    })),
  } }), { times: 1 });
  await inbox.getByRole("button", { name: "Clean up selected (2)" }).click();
  await expect(cardAlert).toContainText("40 worktrees could not be removed:");
  expect((await cardAlert.boundingBox())!.height).toBeLessThan(dashboard.viewportSize()!.height * 0.25);
  await expect(table.getByRole("row").filter({ hasText: "Ship billing webhooks" })).toHaveCount(1);

  // 2) Partial failure renders cleaned count and the per-item failed label + error in role="alert".
  await dashboard.route(
    "**/api/worktrees/inbox-cleanup",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          cleaned: [{ id: "task:ship-billing", label: "Ship billing webhooks", freedBytes: 4096 }],
          failed: [
            {
              id: "leftover:orphan-local",
              label: "orphan-local",
              code: "occupied",
              error: "A terminal session is still inside this worktree.",
            },
          ],
          state: {
            issues: [],
            pendingQuestion: null,
            qaHistory: [],
            savedSelectedIds: null,
            resurfaceRevision: 1,
            lastSweepAt: Date.now(),
          },
        }),
      }),
    { times: 1 },
  );
  await inbox.getByRole("button", { name: "Clean up selected (2)" }).click();
  await expect(cardAlert).toBeVisible();
  await expect(cardAlert).toContainText("Cleaned 1 worktree; 1 worktree could not be removed:");
  await expect(cardAlert).toContainText("orphan-local: A terminal session is still inside this worktree.");

  // 3) "Clean up selected (2)" is the card's Cmd+Enter default while no question is typed (the
  // operator's decision); "Clean up all flagged" never is. Pressed from the keyboard against the
  // real daemon it clears the alert and removes both worktrees on disk.
  await expect(inbox.getByLabel("Ask a question about these worktrees (optional)")).toHaveValue("");
  await expect.soft(inbox.getByRole("button", { name: "Clean up selected (2)" })).toHaveAttribute("data-dialog-default", "keep-open");
  await expect(inbox.getByRole("button", { name: /^Clean up all flagged/ })).not.toHaveAttribute("data-dialog-default", "true");
  const cleanUp = inbox.getByRole("button", { name: "Clean up selected (2)" });
  // Park the pointer first: `shoot` moves it away, and leaving a hovered control closes its tooltip.
  await dashboard.mouse.move(0, 0);
  await cleanUp.focus();
  // Keyboard focus (not a click): a visible ring, and a tooltip that names the shortcut and the
  // deletion it performs, over the card with its two worktrees checked. Captured in both skins.
  await dashboard.keyboard.press("Shift+Tab");
  await dashboard.keyboard.press("Tab");
  await expect(cleanUp).toBeFocused();
  await expect(dashboard.locator(".tooltip", { hasText: "Cmd+Enter while no question is typed" }).first()).toBeVisible();
  await shoot(dashboard, "09-clean-up-selected-focused-dark");
  await fetch(`${daemon.baseURL}/api/ui/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ skin: "orca-light" }) });
  await expect(cleanUp).toBeFocused();
  await expect(dashboard.locator(".tooltip", { hasText: "Cmd+Enter while no question is typed" }).first()).toBeVisible();
  await shoot(dashboard, "10-clean-up-selected-focused-light");
  await fetch(`${daemon.baseURL}/api/ui/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ skin: "orca-dark" }) });
  await expect(cleanUp).toBeFocused();
  await test.step("Cmd+Enter presses Clean up selected (2): both checked worktrees leave the table and the disk", async () => {
    await dashboard.keyboard.press("ControlOrMeta+Enter");
    await expect(cardAlert).toHaveCount(0, { timeout: 30_000 });
    await expect(table.getByRole("row").filter({ hasText: "Ship billing webhooks" })).toHaveCount(0, { timeout: 30_000 });
    await expect(table.getByRole("row").filter({ hasText: "orphan-local" })).toHaveCount(0, { timeout: 30_000 });
    expect(existsSync(completedWt)).toBe(false);
    expect(existsSync(orphanWt)).toBe(false);
  });
  // Remaining removable items: registered-dirty + mystery-folder (2). Active task stays locked.
  await expect(inbox.getByRole("button", { name: "Clean up all flagged (2)" })).toBeEnabled();

  // 8. Settings > Inbox category toggle hides and restores the worktree_cleanup item and asks count.
  await inbox.getByRole("button", { name: "Close (esc)" }).click();
  await expect(inbox).toHaveCount(0);
  await dashboard.goto(`${daemon.baseURL}/#/settings/inbox`);
  const categoryToggle = dashboard.getByRole("checkbox", { name: "Worktree cleanup" });
  await expect(categoryToggle).toBeChecked();
  await categoryToggle.uncheck();
  await expect(dashboard.getByRole("button", { name: /^Inbox, 0 to answer/ })).toBeVisible();
  await categoryToggle.check();
  await expect(dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ })).toBeVisible();

  // 9. Re-open Inbox and click snapshot-bound "Clean up all flagged (2)":
  // removes registered-dirty and mystery-folder, leaves active task untouched on disk.
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  await expect(table).toBeVisible();
  await inbox.getByRole("button", { name: "Clean up all flagged (2)" }).click();
  await expect(table.getByRole("row").filter({ hasText: "registered-dirty" })).toHaveCount(0, { timeout: 30_000 });
  await expect(table.getByRole("row").filter({ hasText: "mystery-folder" })).toHaveCount(0, { timeout: 30_000 });
  expect(existsSync(registeredWt)).toBe(false);
  expect(existsSync(unknownWt)).toBe(false);
  expect(existsSync(lease.path)).toBe(true);
  await expect(activeBox).toBeDisabled();
  await expect(inbox.getByRole("button", { name: "Clean up all flagged (0)" })).toBeDisabled();
  await shoot(dashboard, "04-after-cleanup");

  // 10. Resolving the final active slot outside the Inbox auto-withdraws the card.
  withDaemonDb(daemon, (db) => {
    db.prepare(
      `UPDATE worktree_slots
          SET state = 'ready',
              quarantine_category = NULL,
              quarantine_reason = NULL,
              quarantined_at = NULL,
              active_owner_kind = NULL,
              active_owner_key = NULL,
              active_lease_id = NULL
        WHERE id = ?`,
    ).run(slotId);
  });
  // Trigger a sweep/re-validation via Settings > Worktrees' production endpoint so the daemon observes the resolved slot.
  const finalSweep = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/automatic-cleanup/run`, { data: {} });
  expect(finalSweep.ok()).toBe(true);
  await expect(table).toHaveCount(0, { timeout: 30_000 });
  await expect(dashboard.getByRole("button", { name: /^Inbox, 0 to answer/ })).toBeVisible();
});

async function seedMissingCases(dashboard: Page, daemon: DaemonHandle) {
  const api = daemon.baseURL + "/api";
  async function flag(id: string, enabled: boolean) {
    expect((await dashboard.request.put(api + "/feature-flags", { data: { kind: "flag", id, enabled } })).ok()).toBe(true);
  }
  await flag("inbox-title-bar", true);
  await flag("worktree-cleanup-recovery", false);
  await daemon.shutdown();
  const root = join(daemon.home, "worktrees");
  mkdirSync(root, { recursive: true });
  const names = ["Review deployment notes", "Compare storage options"];
  withDaemonDb(daemon, db => {
    for (const [index, name] of names.entries()) {
      const path = join(root, "scout-" + index);
      git(daemon.repo, "worktree", "add", "--detach", path);
      const now = Date.now();
      db.prepare(`INSERT INTO tasks (id, title, intent, kind, agent, repo_root, worktree_path, provider,
        status, created_at, updated_at, completed_at) VALUES (?, ?, ?, 'ship', 'claude', ?, ?, 'git', 'cancelled', ?, ?, ?)`)
        .run("scout-" + index, name, name, daemon.repo, path, now, now, now);
    }
  });
  await daemon.restart();
  await expect.poll(() => withDaemonDb(daemon, db =>
    db.prepare("SELECT task_id FROM task_worktree_retention WHERE task_id LIKE 'scout-%'").all().length),
  { timeout: 60_000 }).toBe(2);
  await expect.poll(async () => {
    const view = await (await dashboard.request.get(api + "/worktrees")).json();
    return !view.automaticCleanup.running && !!view.automaticCleanup.last;
  }).toBe(true);
  // Only these disposable fixture checkouts. Leave one registration behind.
  git(daemon.repo, "worktree", "remove", join(root, "scout-0"));
  rmSync(join(root, "scout-1"), { recursive: true });
  withDaemonDb(daemon, db => db.prepare(`UPDATE task_worktree_retention SET cleanup_state = 'blocked',
    last_error = 'archive capture failed' WHERE task_id LIKE 'scout-%'`).run());
  await flag("worktree-cleanup-recovery", true);
  return { api, flag, names };
}

function seedInterruptedMoves(daemon: DaemonHandle, names: string[]) {
  const heldAt = Date.now();
  for (const [index, name] of names.entries()) {
    const id = `${heldAt}-${(0xa0000000 + index).toString(16)}`;
    const entry = join(daemon.home, "worktree-holding", id);
    const originalPath = join(daemon.home, "worktrees", name);
    mkdirSync(join(entry, "content"), { recursive: true });
    writeFileSync(join(entry, "manifest.json"), JSON.stringify({
      version: 1, id, kind: "checkout", class: "task-checkout", originalPath, source: originalPath,
      repoRoot: null, heldAt, purgeAt: heldAt + 86_400_000, bytes: 0, state: "moving",
    }));
  }
}

test("Settings navigates cleanup cases in both directions and disables navigation at each boundary", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  // Two full pages and a short final page exercise both directions from the middle.
  // These interrupted moves live only in the fixture's holding area.
  const limit = WORKTREE_CLEANUP_ISSUE_LIMIT;
  const names = Array.from({ length: 2 * limit + 2 }, (_, i) => "review-checkout-" + i);
  seedInterruptedMoves(daemon, names);
  expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "worktree-cleanup-recovery", enabled: true },
  })).ok()).toBe(true);
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  const cases = dashboard.getByRole("region", { name: "Cleanup cases" });
  await expect(cases.getByRole("heading", { name: `Cleanup cases (${names.length})` })).toBeVisible();
  const labels = cases.getByText(/^review-checkout-\d+$/);
  const previous = cases.getByRole("button", { name: "Previous cases" });
  const next = cases.getByRole("button", { name: "Next cases" });
  await expect(labels).toHaveCount(limit);
  const first = await labels.allTextContents();
  await expect(previous).toBeDisabled();
  await expect(next).toBeEnabled();
  await next.scrollIntoViewIfNeeded();
  await shoot(dashboard, "recovery-first-page");

  await next.click();
  await expect(labels.first()).not.toHaveText(first[0]!);
  await expect(labels).toHaveCount(limit);
  const middle = await labels.allTextContents();
  await expect(previous).toBeEnabled();
  await expect(next).toBeEnabled();

  await next.click();
  await expect(labels).toHaveCount(2);
  const last = await labels.allTextContents();
  expect([...first, ...middle, ...last].sort()).toEqual(names.sort());
  await expect(previous).toBeEnabled();
  await expect(next).toBeDisabled();
  await cases.scrollIntoViewIfNeeded();
  await shoot(dashboard, "recovery-last-page");

  await previous.click();
  await expect(labels).toHaveText(middle);
  await expect(previous).toBeEnabled();
  await expect(next).toBeEnabled();
  await previous.click();
  await expect(labels).toHaveText(first);
  await expect(previous).toBeDisabled();
  await expect(next).toBeEnabled();
});

type CleanupWindow = Window & {
  cleanupReplay: (frames: Array<[sequence: number, revision: number, visible: boolean] | "reconnect" | "legacy" | "regroup">) => void;
};

async function installCleanupReplay(dashboard: Page) {
  await dashboard.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url) !== "/events") return;
        let first: Extract<ServerEvent, { type: "snapshot" }> | null = null;
        this.addEventListener("message", event => {
          if (!event.isTrusted) return;
          const live = JSON.parse(event.data) as ServerEvent;
          if (live.type === "snapshot") first = live;
          else if (live.type !== "worktree_cleanup_changed") return;
          const snapshot = first;
          // The snapshot can be taken before the daemon has listed any case, so a replay starts
          // from the latest state the card was sent.
          const original = live.type === "snapshot" ? live.worktreeCleanupAttention : live.state;
          if (!snapshot || !original) return;
          const send = (frame: ServerEvent) => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
          (window as CleanupWindow).cleanupReplay = frames => {
            for (const frame of frames) {
              if (frame === "legacy") {
                send({ type: "worktree_cleanup_changed", state: { ...original, capability: undefined, revision: undefined } });
                continue;
              }
              if (frame === "regroup") {
                // The last case's pull request merges, which moves it into the group drawn first.
                const issues = original.issues.map((issue, i) => i < original.issues.length - 1 || issue.ownership.kind !== "task" ? issue
                  : { ...issue, ownership: { ...issue.ownership, prState: "merged" as const } });
                send({ type: "worktree_cleanup_changed", sequence: 1_000, state: { ...original, issues, revision: 1_000 } });
                continue;
              }
              if (frame === "reconnect") {
                send({ ...snapshot, worktreeCleanupSequence: 3, worktreeCleanupAttention: { ...original, revision: 1 } });
                continue;
              }
              const [sequence, revision, visible] = frame;
              const state = visible ? original : { ...original, issues: [], totalCases: 0, visibleCases: 0 };
              send({ type: "worktree_cleanup_changed", sequence, state: { ...state, revision } });
            }
          };
        });
      }
    };
  });
}

test("recovery ignores duplicate and older sequences and projection revisions, then resets on reconnect", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  await seedMissingCases(dashboard, daemon);
  await installCleanupReplay(dashboard);
  await dashboard.reload();
  const mark = (count: number) => dashboard.getByRole("button", { name: new RegExp("^Inbox, " + count + " to answer") });
  await expect(mark(1)).toBeVisible();
  await dashboard.evaluate(() => (window as CleanupWindow).cleanupReplay([[50, 100, false]]));
  await expect(mark(0)).toBeVisible();
  // Either stale frame would restore the card and advance the revision beyond the
  // next valid update. Open the Inbox to check what actually rendered between frames.
  await dashboard.evaluate(() => (window as CleanupWindow).cleanupReplay([[50, 110, true], [49, 111, true]]));
  await mark(0).click();
  const inbox = dashboard.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toContainText("Nothing to answer");
  await dashboard.evaluate(() => (window as CleanupWindow).cleanupReplay([[51, 101, true]]));
  await expect(inbox.getByRole("region", { name: "Worktree cleanup" })).toBeVisible();
  await inbox.getByRole("button", { name: "Close (esc)" }).click();
  await expect(mark(1)).toBeVisible();
  // Both sequences advance. Only the projection revision prevents these empty
  // frames from clearing the card. Reopen Inbox after each to check the rendered state.
  for (const [sequence, revision] of [[52, 101], [53, 100]] as const) {
    await dashboard.evaluate(([seq, rev]) => (window as CleanupWindow).cleanupReplay([[seq, rev, false]]),
      [sequence, revision] as const);
    await mark(1).click();
    await expect(inbox.getByRole("region", { name: "Worktree cleanup" })).toBeVisible();
    await inbox.getByRole("button", { name: "Close (esc)" }).click();
    await expect(mark(1)).toBeVisible();
  }
  await dashboard.evaluate(() => (window as CleanupWindow).cleanupReplay([[54, 102, false]]));
  await expect(mark(0)).toBeVisible();
  await dashboard.evaluate(() => (window as CleanupWindow).cleanupReplay(["reconnect"]));
  await expect(mark(1)).toBeVisible();
  await dashboard.evaluate(() => (window as CleanupWindow).cleanupReplay([[3, 10, true], [4, 2, false]]));
  await expect(mark(0)).toBeVisible();
});

// A merged pull request moves a case to another group. The person reading it must not lose their place.
test("a case that moves in the list stays open and keeps keyboard focus", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  await seedMissingCases(dashboard, daemon);
  await installCleanupReplay(dashboard);
  await dashboard.reload();
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const table = card.getByRole("table", { name: "Flagged worktrees" });
  const toggles = table.locator("[aria-expanded][aria-controls]");
  const name = await toggles.last().innerText();
  const toggle = table.getByRole("button", { name, exact: true });
  // Both tasks were cancelled, so one group holds them.
  await expect(card.getByRole("rowheader")).toHaveText([/^Stopped/]);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await dashboard.evaluate(() => (window as CleanupWindow).cleanupReplay(["regroup"]));
  await expect(card.getByRole("rowheader")).toHaveText([/^Shipped/, /^Stopped/]);
  await expect(toggles.first()).toHaveText(name);
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toBeFocused();
});

test("recovery keeps missing cases dismissed across windows and reopens one in Worktrees", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { api, flag, names } = await seedMissingCases(dashboard, daemon);
  const legacy = await dashboard.request.post(api + "/worktrees/inbox-cleanup", { data: { itemIds: ["task:scout-0"] } });
  expect(legacy.status()).toBe(409);
  const peer = await dashboard.context().newPage();
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  const mark = (page: Page, count: number) => page.getByRole("button", { name: new RegExp("^Inbox, " + count + " to answer") });
  for (const page of [dashboard, peer]) {
    await page.goto(daemon.baseURL + "/#/fleet");
    await expect(mark(page, 1)).toBeVisible();
  }
  await mark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  // A missing checkout keeps nothing locally. Delete clears what is left of it.
  await expect(card.getByRole("cell", { name: "Checkout missing", exact: true })).toHaveCount(2);
  await expect(card.getByRole("button", { name: "Delete all (2)" })).toBeEnabled();
  await expect(card.getByRole("button", { name: /^(Check|Dismiss|Delete) selected/ })).toHaveCount(0);
  await expect(card).toContainText("No Git registration");
  await expect(card).toContainText("Git registration remains");
  await expect(card.getByRole("button", { name: /Clean up/ })).toHaveCount(0);
  await card.getByRole("checkbox", { name: /Select Review deployment/ }).check();
  await shoot(dashboard, "recovery-inspection");
  const dismissSelected = card.getByRole("button", { name: /Dismiss selected/ });
  await dismissSelected.hover();
  await expect(dashboard.locator(".tooltip").filter({ hasText: "Dismiss selected (1)" })).toBeVisible();
  await dismissFrom(dismissSelected);
  await expect(card).not.toContainText(names[0]!);
  await expect(mark(peer, 1)).toBeVisible();
  await dashboard.setViewportSize({ width: 440, height: 850 });
  const compare = card.getByRole("button", { name: /^Compare storage/ });
  const defer = card.getByRole("group", { name: /Actions for Compare storage/ }).getByRole("button", { name: /^Dismiss Compare storage/ });
  await expect(defer).toBeHidden();
  await compare.click();
  await expect(defer).toBeVisible();
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  // This narrow, the actions follow the cases, and nothing hides them once scrolled to.
  await card.getByRole("checkbox", { name: /Select Compare storage/ }).check();
  await card.getByRole("button", { name: /Check selected/ }).scrollIntoViewIfNeeded();
  await expect(card.getByRole("button", { name: /Check selected/ })).toBeInViewport();
  await shoot(dashboard, "recovery-narrow");
  await dismissFrom(defer);
  await expect(mark(peer, 0)).toBeVisible();
  await expect(card).toHaveCount(0);
  await shoot(dashboard, "recovery-cleared");
  await dashboard.getByRole("dialog", { name: "Attention inbox" }).getByRole("button", { name: "Close (esc)" }).click();
  expect((await dashboard.request.post(api + "/worktrees/automatic-cleanup/run", { data: {} })).ok()).toBe(true);
  await peer.reload();
  await expect(mark(peer, 0)).toBeVisible();
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  const cases = dashboard.getByRole("region", { name: "Cleanup cases" });
  const restore = cases.getByRole("button", { name: "Show in Inbox" });
  await expect(restore).toHaveCount(2);
  await cases.scrollIntoViewIfNeeded();
  await expect(restore.first()).toBeInViewport();
  await shoot(dashboard, "recovery-restore");
  await restore.first().hover();
  await expect(dashboard.locator(".tooltip").filter({ hasText: "Return this cleanup case to Inbox" })).toBeVisible();
  await restore.first().click();
  await expect(restore).toHaveCount(1);
  await mark(peer, 1).click();
  const peerCard = peer.getByRole("region", { name: "Worktree cleanup" });
  await expect(peerCard.getByRole("checkbox")).toHaveCount(1);
  await dismissFrom(cardDismiss(peerCard));
  await expect(mark(dashboard, 0)).toBeVisible();
  await flag("worktree-cleanup-recovery", false);
  await expect(cases).toHaveCount(0);
  await flag("worktree-cleanup-recovery", true);
  await expect(restore).toHaveCount(2);
  await peer.close();
});

for (const [failure, message] of [
  ["failed preview", "Couldn’t prepare cleanup. Refresh and review the current cases."],
  ["malformed preview", "Couldn’t prepare cleanup. Refresh and review the current cases."],
  ["rejected execution", "Review changed. Check the current selection again."],
  ["unavailable receipt", "Outcome unknown. Check Cleanup history in Worktrees."],
] as const) {
  test("ordinary cleanup restores controls without retrying after " + failure, async ({ dashboard, daemon }) => {
    await seedMissingCases(dashboard, daemon);
    await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
    const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
    const selected = card.getByRole("checkbox", { name: /Select Review deployment/ });
    await selected.check();
    const check = card.getByRole("button", { name: /Check selected/ });
    const calls: string[] = [];
    let requestId: string;
    await dashboard.route("**/inbox-cleanup/preview", async route => {
      calls.push("preview");
      const body = route.request().postDataJSON();
      expect(body).not.toHaveProperty("removeEmpty");
      expect(body.targets).toHaveLength(1);
      requestId = body.requestId;
      if (failure === "malformed preview") {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        return route.fulfill({ json: { ...await response.json(), token: null } });
      }
      return failure === "failed preview" ? route.fulfill({ status: 503 }) : route.continue();
    });
    await dashboard.route("**/inbox-cleanup/execute", async route => {
      calls.push("execute");
      expect(route.request().postDataJSON().requestId).toBe(requestId);
      if (failure !== "unavailable receipt") return route.fulfill({ status: 409 });
      // Lose the response after acceptance, then fail the lookup for that same request.
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort();
    });
    await dashboard.route("**/inbox-cleanup/operations/*", route => {
      calls.push("lookup");
      expect(route.request().url()).toBe(daemon.baseURL + "/api/worktrees/inbox-cleanup/operations/" + requestId);
      return route.fulfill({ status: 503 });
    });

    await check.click();
    const status = card.getByRole("status").filter({ hasText: message });
    await expect(status).toBeVisible();
    await expect(selected).toBeChecked();
    await expect(selected).toBeEnabled();
    await expect(check).toBeEnabled();
    await expect(card.getByRole("button", { name: /^Select all/ })).toBeEnabled();
    await shoot(dashboard, "ordinary-" + failure.replace(" ", "-"));
    await status.getByRole("button", { name: "Dismiss result" }).click();
    await expect(status).toHaveCount(0);
    expect(calls).toEqual(failure.endsWith("preview") ? ["preview"]
      : failure === "rejected execution" ? ["preview", "execute"] : ["preview", "execute", "lookup"]);
  });
}

for (const unavailable of [false, true]) {
  test("ordinary cleanup refreshes a pending receipt when history fails and the lookup " +
    (unavailable ? "fails" : "succeeds"), async ({ dashboard, daemon }) => {
    await seedMissingCases(dashboard, daemon);
    await dashboard.route("**/inbox-cleanup/history?*", route => route.fulfill({ status: 503 }));
    await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
    const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
    await card.getByRole("checkbox", { name: /Select Review deployment/ }).check();
    let executions = 0;
    let requestId: string;
    await dashboard.route("**/inbox-cleanup/execute", async route => {
      executions++;
      requestId = route.request().postDataJSON().requestId;
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    });
    let lookups = 0;
    await dashboard.route("**/inbox-cleanup/operations/*", async route => {
      expect(route.request().url()).toBe(daemon.baseURL + "/api/worktrees/inbox-cleanup/operations/" + requestId);
      if (++lookups > 1) return unavailable ? route.fulfill({ status: 503 }) : route.continue();
      const receipt = CleanupReceipt.parse(await (await route.fetch()).json());
      await route.fulfill({ json: { ...receipt, finishedAt: null,
        targets: receipt.targets.map(t => ({ ...t, outcome: "pending" })) } });
    });
    await card.getByRole("button", { name: /Check selected/ }).click();
    const status = card.getByRole("status").filter({ hasText: unavailable
      ? "Outcome unknown. Check Cleanup history in Worktrees." : "1 blocked" });
    await expect(status).toBeVisible();
    await status.getByRole("button", { name: "Dismiss result" }).click();
    await expect(status).toHaveCount(0);
    expect(executions).toBe(1);
    expect(lookups).toBeGreaterThanOrEqual(2);
  });
}

test("ordinary cleanup survives a lost response, card dismissal and daemon restart", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  await seedMissingCases(dashboard, daemon);
  const peer = await dashboard.context().newPage();
  await peer.goto(daemon.baseURL + "/#/settings/worktrees");
  const history = peer.getByRole("region", { name: "Cleanup history" });
  await expect(history).toContainText("No cleanup attempts");
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await card.getByRole("checkbox", { name: /Select Review deployment/ }).check();
  await dashboard.route("**/inbox-cleanup/execute", async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await expect(history).toContainText("1 blocked");
    await route.abort();
  });
  await card.getByRole("button", { name: /Check selected/ }).click();
  const result = card.getByRole("status").filter({ hasText: "1 blocked" });
  await expect(result).toContainText("scout-0");
  await expect(result).not.toContainText("scout-1");
  await shoot(dashboard, "ordinary-result");
  await result.getByRole("button", { name: /Dismiss/ }).press("Enter");
  await expect(result).toHaveCount(0);
  const lastAttempt = card.getByText(/Last cleanup attempt/);
  await expect(lastAttempt).toHaveAccessibleDescription("Show or hide the last cleanup results");
  await lastAttempt.click();
  await expect(card.getByText(/1 blocked/)).toBeVisible();
  await dismissFrom(cardDismiss(card));
  await expect(card).toHaveCount(0);
  await peer.close();
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.setViewportSize({ width: 440, height: 850 });
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  await dashboard.reload();
  const saved = dashboard.getByRole("region", { name: "Cleanup history" });
  await expect(saved).toContainText("1 blocked");
  await expect(saved).toContainText("Archive incomplete");
  await expect(saved).toContainText("scout-0");
  await expect(saved).not.toContainText("scout-1");
  await saved.scrollIntoViewIfNeeded();
  expect(await saved.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await shoot(dashboard, "ordinary-history");
});

test("select all covers the displayed unlocked cases only, and a check of them and pages through saved attempts", async ({ dashboard, daemon }) => {
  test.setTimeout(240_000);
  const api = daemon.baseURL + "/api";
  const base = api + "/worktrees/inbox-cleanup/";
  const limit = WORKTREE_CLEANUP_ISSUE_LIMIT;
  // Two locked slots and one off-page row keep a locked case visible for
  // every ordering of the physical case IDs.
  const leases: { leaseId: string; path: string }[] = [];
  for (const label of ["First locked checkout", "Second locked checkout"]) {
    const acquired = await dashboard.request.post(api + "/worktrees/manual/acquire", {
      data: { repositoryPath: daemon.repo, label },
    });
    expect(acquired.status()).toBe(201);
    leases.push(await acquired.json());
  }
  await daemon.shutdown();
  withDaemonDb(daemon, db => {
    const now = Date.now();
    for (const [index, lease] of leases.entries()) {
      const id = "locked-" + index;
      db.prepare(`INSERT INTO tasks (id, title, intent, kind, agent, repo_root, worktree_path, provider,
        worktree_lease_id, status, created_at, updated_at)
        VALUES (?, ?, 'Build', 'ship', 'claude', ?, ?, 'mission', ?, 'backlog', ?, ?)`)
        .run(id, "Locked build " + index, daemon.repo, lease.path, lease.leaseId, now, now);
      db.prepare(`UPDATE worktree_slots SET state='quarantined', quarantine_category='state',
        quarantine_reason='active checkout', quarantined_at=?, active_owner_kind='task', active_owner_key=?
        WHERE active_lease_id=?`).run(now, id + ":0", lease.leaseId);
    }
  });
  await daemon.restart();
  await expect.poll(async () => {
    const view = (await (await dashboard.request.get(api + "/worktrees")).json()).automaticCleanup;
    return !view.running && !!view.last;
  }).toBe(true);
  seedInterruptedMoves(daemon, Array.from({ length: limit - 1 }, (_, i) => "held-folder-" + i));
  for (const id of ["inbox-title-bar", "worktree-cleanup-recovery"]) {
    expect((await dashboard.request.put(api + "/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.reload();
  // Open in a window too short for a sticky dock, then grow it: focus must clear the dock it gains.
  const size = dashboard.viewportSize()!;
  await dashboard.setViewportSize({ width: size.width, height: 620 });
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await expect(card).toBeVisible();
  await dashboard.setViewportSize(size);
  await expect(card.getByRole("checkbox", { name: /Cannot select/ }).first()).toBeDisabled();
  await expect(card.getByRole("checkbox")).toHaveCount(limit);
  const cases = async (offset: number) =>
    (await (await dashboard.request.get(base + "cases?offset=" + offset)).json()).issues as RecoveryIssue[];
  const displayed = await cases(0);
  const rest = await cases(limit);
  expect(rest).toHaveLength(1);
  const unlocked = displayed.filter(i => i.recovery.actionability !== "locked");
  expect(unlocked.length).toBeGreaterThan(0);
  expect(unlocked.length).toBeLessThan(limit);
  await expect(card.getByRole("button", { name: "Force remove selected…" })).toHaveCount(0);
  await card.getByRole("button", { name: "Select all (" + unlocked.length + ")" }).click();
  await expect(card.getByRole("checkbox", { checked: true })).toHaveCount(unlocked.length);
  await expect(card.getByRole("button", { name: "Clear selection" })).toBeVisible();
  await expect(card.getByRole("button", { name: `Delete selected (${unlocked.length})` })).toBeEnabled();
  // The actions stay in reach at both ends of a full page of cases.
  const check = card.getByRole("button", { name: /^Check selected/ });
  const toggles = card.getByRole("table", { name: "Flagged worktrees" }).getByRole("button", { expanded: false });
  await expect(toggles).toHaveCount(limit);
  for (const edge of [toggles.first(), toggles.last()]) {
    await edge.focus();
    await expect(edge).toBeInViewport({ ratio: 1 });
    await expect(check).toBeInViewport({ ratio: 1 });
    const [row, dock] = await Promise.all([edge.boundingBox(), check.boundingBox()]);
    expect(row!.y + row!.height, "the dock must not cover the focused case").toBeLessThan(dock!.y);
  }
  // Tab through the middle of the list too: a control under the dock is in the scrollport but not in sight.
  await toggles.first().focus();
  for (let step = 0; step < 40; step++) {
    await dashboard.keyboard.press("Tab");
    const [bottom, dockTop] = await check.evaluate((button) => [
      document.activeElement!.getBoundingClientRect().bottom, button.getBoundingClientRect().top,
    ]);
    expect(bottom, `the dock covers the control focused by Tab ${step + 1}`).toBeLessThan(dockTop!);
  }
  await expect(card.getByRole("cell", { name: "In use, so it is skipped" }).first()).toBeVisible();
  // Rows in use sit in a group of their own, which offers no Delete. Every other row is counted.
  await expect(card.getByRole("rowheader", { name: /^In use/ }).getByRole("button")).toHaveCount(0);
  await expect(card.getByRole("button", { name: `Delete all (${unlocked.length})` })).toBeVisible();
  await expect(card.getByRole("button", { name: `Delete these (${unlocked.length})` })).toBeVisible();
  await expect(card.getByText(/can’t be deleted here/)).toHaveCount(0);
  await shoot(dashboard, "select-all");
  const response = dashboard.waitForResponse(base + "execute", { timeout: DELETE_MS });
  await card.getByRole("button", { name: "Check selected (" + unlocked.length + ")" }).click();
  const receipt = CleanupReceipt.parse(await (await response).json());
  expect(receipt.targets.map(t => t.id)).toEqual(unlocked.map(i => i.id));
  expect(receipt.targets.some(t => t.id === rest[0]!.id || leases.some(lease => t.path === lease.path))).toBe(false);
  await expect(card.getByRole("status").filter({ hasText: unlocked.length + " blocked" })).toBeVisible();

  await dashboard.getByRole("dialog", { name: "Attention inbox" }).getByRole("button", { name: "Close (esc)" }).click();
  // One page of older attempts places exactly one record on the second page.
  const pageSize = WORKTREE_CLEANUP_HISTORY_PAGE_SIZE;
  withDaemonDb(daemon, db => {
    for (let i = 1; i <= pageSize; i++) {
      const id = crypto.randomUUID();
      const at = receipt.startedAt - i * 1000;
      const target = { ...receipt.targets[0]!, path: join(daemon.home, "attempt-" + i), updatedAt: at };
      db.prepare(`INSERT INTO worktree_cleanup_requests
        (request_id, operator, action, selection_digest, consent_digest, started_at, finished_at, unresolved)
        VALUES (?, 'local', 'ordinary', 'fixture', 'fixture', ?, ?, 0)`).run(id, at, at);
      db.prepare("INSERT INTO worktree_cleanup_targets VALUES (?, 0, ?, ?)").run(id, target.id, JSON.stringify(target));
    }
  });
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  const history = dashboard.getByRole("region", { name: "Cleanup history" });
  const newer = history.getByRole("button", { name: "Newer attempts" });
  const older = history.getByRole("button", { name: "Older attempts" });
  const first = [...receipt.targets.map(t => t.path),
    ...Array.from({ length: pageSize - 1 }, (_, i) => join(daemon.home, "attempt-" + (i + 1)))];
  await expect(history.locator("code")).toHaveText(first);
  await expect(newer).toBeDisabled();
  await expect(older).toBeEnabled();
  await older.click();
  await expect(history.locator("code")).toHaveText([join(daemon.home, "attempt-" + pageSize)]);
  await expect(newer).toBeEnabled();
  await expect(older).toBeDisabled();
  await history.scrollIntoViewIfNeeded();
  await shoot(dashboard, "ordinary-older");
  await newer.click();
  await expect(history.locator("code")).toHaveText(first);
  await expect(newer).toBeDisabled();
  await expect(older).toBeEnabled();
});

test("ordinary cleanup refuses unsafe capture of an empty folder and retains the reason in history", async ({ dashboard, daemon }) => {
  const canPin = process.platform === "darwin" && statfsSync(daemon.home).type === 26;
  test.setTimeout(180_000);
  const api = daemon.baseURL + "/api";
  for (const id of ["inbox-title-bar", "worktree-cleanup-recovery"]) {
    expect((await dashboard.request.put(api + "/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  await expect.poll(async () => {
    const view = (await (await dashboard.request.get(api + "/worktrees")).json()).automaticCleanup;
    return !view.running && !!view.last;
  }).toBe(true);
  const folder = join(daemon.home, "worktrees", "reviewed-folder");
  const sibling = join(daemon.home, "worktrees", "unselected-folder");
  mkdirSync(folder, { recursive: true });
  mkdirSync(sibling);
  writeFileSync(join(sibling, "notes.txt"), "untouched");
  settle(sibling);
  const identities = () => [folder, sibling].map(path => statSync(path, { bigint: true }).ino);
  const before = identities();
  writeFileSync(join(folder, "draft.txt"), "keep");
  settle(folder);
  expect((await dashboard.request.post(api + "/worktrees/automatic-cleanup/run", { data: {} })).ok()).toBe(true);
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await expect(card).toContainText("reviewed-folder");
  renameSync(join(folder, "draft.txt"), join(daemon.home, "saved-draft.txt"));
  settle(folder);
  await card.getByRole("checkbox", { name: /Select reviewed-folder/ }).check();
  await expect(card.getByRole("checkbox", { name: /Select unselected-folder/ })).not.toBeChecked();
  const check = card.getByRole("button", { name: /Check selected/ });
  const first = dashboard.waitForResponse(api + "/worktrees/inbox-cleanup/execute");
  await check.click();
  // A check prepared against the original file inventory must skip the change.
  // If the live projection already caught up, the first review sees an empty folder.
  const observed = CleanupReceipt.parse(await (await first).json()).targets[0]!;
  if (observed.outcome === "skipped") {
    expect(observed.reason).toBe("changed");
    await expect(card).toContainText("1 skipped");
    await check.click();
  }
  const status = card.getByRole("status").filter({ hasText: "1 blocked" });
  await expect(status).toBeVisible();
  await expect(card).toContainText("1 local file is only here");
  await expect(card.getByRole("button", { name: "Delete all (2)" })).toBeEnabled();
  if (canPin) await expect(status).toContainText("only the reviewed folder moves");
  await expect(card.getByRole("button", { name: "Remove empty folder" })).toHaveCount(0);
  await expect(status).not.toContainText("unselected-folder");
  await shoot(dashboard, "ordinary-selection-blocked");
  await status.getByRole("button", { name: "Dismiss result" }).click();
  await dashboard.getByRole("dialog", { name: "Attention inbox" }).getByRole("button", { name: "Close (esc)" }).click();
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  const history = dashboard.getByRole("region", { name: "Cleanup history" });
  await expect(history).toContainText("1 blocked");
  await expect(history).toContainText("reviewed-folder");
  if (canPin) await expect(history).toContainText("only the reviewed folder moves");
  const page = CleanupHistory.parse(await (await dashboard.request.get(api + "/worktrees/inbox-cleanup/history")).json());
  const latest = page.items[0]!.targets[0]!;
  expect(latest.outcome).toBe("blocked");
  if (canPin) expect(latest.reason).toBe("capture");
  expect(page.items[0]!.targets.map(t => t.path)).toEqual([folder]);
  expect(identities()).toEqual(before);
  expect(readFileSync(join(sibling, "notes.txt"), "utf8")).toBe("untouched");
  expect(existsSync(join(daemon.home, ".empty-worktree-staging"))).toBe(false);
  expect(readFileSync(join(daemon.home, "saved-draft.txt"), "utf8")).toBe("keep");
  await history.scrollIntoViewIfNeeded();
  await shoot(dashboard, "ordinary-selection-history");
});

test("force history distinguishes incomplete owner effects from a remaining Git registration", async ({ dashboard, daemon }) => {
  const api = daemon.baseURL + "/api";
  expect((await dashboard.request.put(api + "/feature-flags", {
    data: { kind: "flag", id: "worktree-cleanup-recovery", enabled: true },
  })).ok()).toBe(true);
  const now = Date.now();
  const targets = [
    ["leftover", "unregistered", "filesRemain"],
    ["pool-slot", "missing", "slotRemains"],
    ["holding-entry", "unknown", "manifestRemains"],
    ["registered-leftover", "missing-registered", "partial"],
  ].map(([kind, presence, reason], i) => ({
    id: String(i).repeat(64), caseId: String(i).repeat(64), generation: "a".repeat(64),
    path: "/fixture/" + kind, repository: null, outcome: "uncertain", kind, presence, reason,
    freedBytes: null, updatedAt: now,
  }));
  const receipt = { action: "force", requestId: crypto.randomUUID(), startedAt: now, finishedAt: now, targets };
  await dashboard.route(api + "/worktrees/inbox-cleanup/history*", route =>
    route.fulfill({ json: { items: [receipt], more: false } }));
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  await dashboard.reload();
  const history = dashboard.getByRole("region", { name: "Cleanup history" });
  await expect(history).toContainText("4 uncertain");
  await expect(history).toContainText("Some files remain");
  await expect(history).toContainText("The pool still reserves this slot");
  await expect(history).toContainText("The holding manifest remains");
  await expect(history.getByText("Directory removed. Git registration remains.", { exact: false })).toHaveCount(1);
  await history.scrollIntoViewIfNeeded();
  await shoot(dashboard, "force-incomplete-owners");
});

async function seedForceCases(dashboard: Page, daemon: DaemonHandle) {
  const api = daemon.baseURL + "/api";
  const base = api + "/worktrees/inbox-cleanup/";
  for (const id of ["inbox-title-bar", "worktree-cleanup-recovery"]) {
    expect((await dashboard.request.put(api + "/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  await expect.poll(async () => {
    const view = (await (await dashboard.request.get(api + "/worktrees")).json()).automaticCleanup;
    return !view.running && !!view.last;
  }).toBe(true);
  for (const name of ["draft", "changed-lease", "in-use"]) {
    const dir = join(daemon.home, "worktrees", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes.txt"), "local draft");
    settle(dir);
  }
  expect((await dashboard.request.post(api + "/worktrees/automatic-cleanup/run", { data: {} })).ok()).toBe(true);
  const rows = (await (await dashboard.request.get(base + "cases?offset=0")).json()).issues as RecoveryIssue[];
  expect(rows).toHaveLength(3);
  return { base, rows };
}

test("abandoned force preparation releases the card and cancels a late review", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { base, rows } = await seedForceCases(dashboard, daemon);
  const row = rows.find(r => r.path.endsWith("/draft"))!;
  const selection = { id: row.id, generation: row.recovery.generation };
  const preview = Promise.withResolvers<Route>();
  const cancellations: unknown[] = [];
  let executions = 0;
  await installCleanupReplay(dashboard);
  await dashboard.route(base + "force-choices", route => route.fulfill({ json: [{ ...selection, blocker: null }] }));
  await dashboard.route(base + "preview", route => preview.resolve(route));
  await dashboard.route(base + "cancel", route => {
    cancellations.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await dashboard.route(base + "execute", route => {
    executions++;
    return route.abort();
  });
  await dashboard.reload();
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await card.getByRole("checkbox", { name: /Force remove .*draft$/ }).check();
  await card.getByRole("button", { name: "Force remove selected…" }).click();
  const route = await preview.promise;
  const { requestId } = route.request().postDataJSON();
  await expect(card.getByRole("textbox")).toBeDisabled();
  await dashboard.evaluate(() => (window as CleanupWindow).cleanupReplay(["legacy"]));
  const cleanup = card.getByRole("button", { name: /Clean up all flagged/ });
  await expect(cleanup).toBeEnabled();
  const token = "d".repeat(64);
  await route.fulfill({ json: CleanupReview.parse({ requestId, action: "force", token, expiresAt: Date.now() + 120_000,
    targets: [{ ...selection, caseId: row.recovery.caseId, path: row.path, kind: row.targetKind, repository: null,
      presence: row.recovery.presence, outcome: "ready", reason: "verified", freedBytes: null, updatedAt: Date.now(),
      loss: { branch: null, files: 1, ignored: 0, unpublished: null, unlock: false, heldCopy: false } }],
  }) });
  await expect.poll(() => cancellations).toEqual([{ requestId, action: "force", token }]);
  await expect(cleanup).toBeEnabled();
  await expect(dashboard.getByRole("dialog", { name: /^Permanently remove/ })).toHaveCount(0);
  expect(executions).toBe(0);
});

test("force review excludes blocked choices and refuses missing loss, empty and expired approvals", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { base, rows } = await seedForceCases(dashboard, daemon);
  const choices = rows.map(row => ({ id: row.id, generation: row.recovery.generation,
    blocker: row.path.endsWith("/in-use") ? "occupied" : null }));
  const eligible = choices.filter(c => !c.blocker).map(({ id, generation }) => ({ id, generation }));
  expect(eligible).toHaveLength(2);
  let mode: "missing-loss" | "empty" | "expired" = "missing-loss";
  let executions = 0;
  await dashboard.route(base + "force-choices", route => route.fulfill({ json: choices }));
  await dashboard.route(base + "execute", route => {
    executions++;
    return route.abort();
  });
  await dashboard.route(base + "cancel", route => route.fulfill({ json: { ok: true } }));
  await dashboard.route(base + "preview", route => {
    const { requestId, action, targets } = route.request().postDataJSON();
    expect(action).toBe("force");
    expect(targets).toEqual(eligible);
    const empty = mode === "empty";
    const now = Date.now();
    return route.fulfill({ json: {
      requestId, action, token: "b".repeat(64), expiresAt: now + (mode === "expired" ? -1 : 120_000),
      targets: eligible.map((target, index) => {
        const row = rows.find(r => r.id === target.id)!;
        return { ...target, caseId: row.recovery.caseId, path: "/fixture/" + row.path.split("/").pop(),
          repository: null, kind: row.targetKind, presence: row.recovery.presence, freedBytes: null, updatedAt: now,
          outcome: empty ? "blocked" : "ready", reason: empty ? "occupied" : "verified",
          loss: empty || (mode === "missing-loss" && index === 1) ? undefined
            : { branch: null, files: 2, ignored: 1, unpublished: null, unlock: false, heldCopy: false } };
      }),
    } });
  });
  await dashboard.reload();
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const action = card.getByRole("button", { name: "Force remove selected…" });
  const all = card.getByRole("checkbox", { name: "Select all eligible for force removal (2)" });
  const blocked = card.getByRole("checkbox", { name: /Force remove .*in-use$/ });
  await expect(all).toHaveAccessibleDescription("Select all eligible worktrees on this page for review");
  await expect(card.getByRole("checkbox", { name: /Force remove .*draft$/ }))
    .toHaveAccessibleDescription("Include this worktree in the force removal review");
  await expect(blocked).toHaveAccessibleDescription("Checkout may be in use. Check sessions and grants first.");
  await expect(blocked).toBeDisabled();
  await all.check();
  await expect(blocked).not.toBeChecked();
  const modal = dashboard.getByRole("dialog", { name: /^Permanently remove/ });
  await action.click();
  await expect(card.getByRole("status")).toContainText("Couldn’t prepare force removal");
  await expect(modal).toHaveCount(0);
  await expect(all).toBeEnabled();
  await expect(action).toBeEnabled();

  for (const scenario of ["empty", "expired"] as const) {
    mode = scenario;
    await action.click();
    await expectContentClearsBorder(modal);
    const count = scenario === "empty" ? 0 : 2;
    await expect(modal).toContainText(`2 selected · ${count} eligible · ${2 - count} skipped`);
    if (scenario === "expired") await expect(modal.getByRole("alert")).toContainText("Review expired");
    const confirm = modal.getByRole("button", { name: `Permanently remove ${count} worktrees` });
    await expect(confirm).toBeDisabled();
    await confirm.evaluate(button => (button as HTMLButtonElement).click());
    await shoot(dashboard, "force-review-" + scenario);
    await modal.getByRole("button", { name: "Cancel" }).click();
    await expect(action).toBeEnabled();
    expect(executions).toBe(0);
  }
});

test("force review rejects ordinary previews and receipts with matching request IDs without retrying", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { base, rows } = await seedForceCases(dashboard, daemon);
  const row = rows.find(r => r.path.endsWith("/draft"))!;
  const selection = { id: row.id, generation: row.recovery.generation };
  const target = { ...selection, caseId: row.recovery.caseId, path: "/fixture/draft", repository: null,
    kind: row.targetKind, presence: row.recovery.presence, freedBytes: null, updatedAt: Date.now(),
    outcome: "ready", reason: "verified",
    loss: { branch: "draft", files: 1, ignored: 0, unpublished: null, unlock: false, heldCopy: false } };
  const token = "c".repeat(64);
  const calls: string[] = [];
  let requestId: string;
  let wrongPreview = true;
  let pending = false;
  const ordinaryReceipt = () => CleanupReceipt.parse({ requestId, action: "ordinary", startedAt: Date.now(),
    finishedAt: Date.now(), targets: [{ ...target, outcome: "blocked", reason: "local" }] });
  await dashboard.route(base + "force-choices", route => route.fulfill({ json: [{ ...selection, blocker: null }] }));
  await dashboard.route(base + "preview", route => {
    calls.push("preview");
    const body = route.request().postDataJSON();
    requestId = body.requestId;
    expect(body).toEqual({ requestId, action: "force", targets: [selection] });
    return route.fulfill({ json: CleanupReview.parse({ requestId, action: wrongPreview ? "ordinary" : "force",
      token, expiresAt: Date.now() + 120_000, targets: [target] }) });
  });
  await dashboard.route(base + "execute", route => {
    calls.push("execute");
    expect(route.request().postDataJSON()).toEqual({ requestId, action: "force", token });
    return route.fulfill({ json: pending ? { ...ordinaryReceipt(), action: "force", finishedAt: null,
      targets: [{ ...target, outcome: "pending" }] } : ordinaryReceipt() });
  });
  await dashboard.route(base + "operations/*", route => {
    calls.push("lookup");
    expect(route.request().method()).toBe("GET");
    expect(route.request().url()).toBe(base + "operations/" + requestId);
    return route.fulfill({ json: ordinaryReceipt() });
  });
  await dashboard.reload();
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const select = card.getByRole("checkbox", { name: /Force remove .*draft$/ });
  const action = card.getByRole("button", { name: "Force remove selected…" });
  const modal = dashboard.getByRole("dialog", { name: "Permanently remove 1 worktree?" });
  const status = card.getByRole("status");
  await select.check();
  await action.click();
  await expect(status).toContainText("Couldn’t prepare force removal");
  await expect(modal).toHaveCount(0);
  expect(calls).toEqual(["preview"]);

  wrongPreview = false;
  // Both a mismatched POST reply and a pending force receipt require a
  // read-only lookup. Its action must also match the confirmed review.
  for (const pendingReply of [false, true]) {
    pending = pendingReply;
    calls.length = 0;
    await select.check();
    await action.click();
    await expectContentClearsBorder(modal);
    await modal.getByRole("button", { name: "Permanently remove 1 worktree" }).click();
    await expect(status).toContainText("Outcome unknown. Check Cleanup history in Worktrees.");
    await expect(status).not.toContainText("1 blocked");
    await expect(select).toBeEnabled();
    if (!pending) await shoot(dashboard, "force-wrong-action");
    await status.getByRole("button", { name: "Dismiss result" }).click();
    await expect(status).toHaveCount(0);
    expect(calls).toEqual(["preview", "execute", "lookup"]);
  }
});

test("force removal is separate from the first blocked check, cancels and confirms a frozen page once", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { base, rows } = await seedForceCases(dashboard, daemon);
  const open = () => dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  await open();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const action = card.getByRole("button", { name: "Force remove selected…" });
  await expect(action).toHaveCount(0);
  await checkEverything(card);
  await expect(card.getByRole("status").filter({ hasText: "3 blocked" })).toBeVisible();
  // Nothing here can be force removed, so it is not offered. Delete covers every one of them.
  await expect(action).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Delete all (3)" })).toBeEnabled();
  await shoot(dashboard, "force-unavailable");

  // The shipped backend has no exclusive storage. Script only this provider's
  // responses so the real dashboard can exercise the enabled interaction.
  const targets = rows.map(r => ({ id: r.id, generation: r.recovery.generation }));
  let cancelled = 0;
  let executions = 0;
  let reviewed = "";
  let receipt: CleanupReceipt | undefined;
  const token = "a".repeat(64);
  const results = rows.map((r, i) => {
    const blocked = r.path.endsWith("/in-use");
    const draft = r.path.endsWith("/draft");
    return {
      ...targets[i], caseId: r.recovery.caseId, path: "/fixture/worktrees/" + r.path.split("/").pop(),
      repository: "/fixture/project", kind: draft ? "registered-leftover" : "pool-slot", presence: "registered",
      outcome: blocked ? "blocked" : "ready", reason: blocked ? "occupied" : "verified",
      loss: blocked ? undefined : { branch: draft ? "feature" : null, files: 4, ignored: 1, unpublished: null,
        unlock: draft, heldCopy: false }, freedBytes: null, updatedAt: Date.now(),
    };
  });
  await dashboard.route(base + "force-choices", route => route.fulfill({ json: targets.map(t => ({ ...t, blocker: null })) }));
  await dashboard.route(base + "preview", async route => {
    const request = route.request().postDataJSON();
    expect(request.targets).toEqual(targets);
    expect(request.action).toBe("force");
    expect(request.requestId).not.toBe(reviewed);
    reviewed = request.requestId;
    await route.fulfill({ json: { requestId: reviewed, action: "force", token, expiresAt: Date.now() + 120000, targets: results } });
  });
  await dashboard.route(base + "cancel", async route => {
    expect(route.request().postDataJSON()).toEqual({ requestId: reviewed, action: "force", token });
    cancelled++;
    await route.fulfill({ json: { ok: true } });
  });
  await dashboard.route(base + "execute", async route => {
    const request = route.request().postDataJSON();
    expect(request).toEqual({ requestId: reviewed, action: "force", token });
    executions++;
    receipt = CleanupReceipt.parse({ action: "force", requestId: reviewed, startedAt: Date.now(), finishedAt: Date.now(),
      targets: results.map(r => r.outcome === "blocked" ? r : r.path.endsWith("/changed-lease")
        ? { ...r, presence: "unknown", outcome: "skipped", reason: "changed" }
        : { ...r, presence: "missing", outcome: "removed", reason: "permanent" }) });
    await route.abort();
  });
  await dashboard.route(base + "operations/*", route => route.fulfill({ json: receipt }));
  // The isolated provider also reports an ordinary check waiting on this lease.
  // The separate Git-lock case exercises the real deadline and control routes.
  const writer = results.find(row => row.path.endsWith("/changed-lease"))!;
  const at = Date.now();
  const waiting = CleanupHistory.parse({ items: [], more: false, active: [{
    requestId: crypto.randomUUID(), target: { ...writer, outcome: "failed", reason: "contention",
      retry: { slot: 1, dueAt: at + 30_000, running: false, paused: false, stop: null,
        attempts: [{ at, reason: "contention" }] } },
  }] });
  await dashboard.route(base + "history*", route => route.fulfill({ json: waiting }));
  await dashboard.reload();
  await open();
  const all = card.getByRole("checkbox", { name: /Select all eligible for force removal/ });
  await expect(all).not.toBeChecked();
  await expect(action).toBeDisabled();
  await card.getByRole("checkbox", { name: /Force remove .*draft$/ }).check();
  await expect(action).toBeEnabled();
  await all.check();
  await expect(card.getByRole("button", { name: "Retry now" })).toBeEnabled();
  await expect(card).toContainText("Retry 1 of 2");
  await expect(action).toBeEnabled();
  await shoot(dashboard, "retry-force-choice");
  await action.click();
  const modal = dashboard.getByRole("dialog", { name: "Permanently remove 2 worktrees?" });
  await expect(modal.getByRole("button", { name: "Cancel" })).toBeFocused();
  await expect(modal).toContainText("3 selected · 2 eligible · 1 skipped");
  await expect(modal).toContainText("staged, unstaged, untracked and ignored files");
  await expect(modal).toContainText("There is no Undo");
  await expect(modal).toContainText("Detached HEAD");
  await expectContentClearsBorder(modal);
  await shoot(dashboard, "force-review");
  await dashboard.keyboard.press("Escape");
  await expect(action).toBeFocused();
  await expect.poll(() => cancelled).toBe(1);
  expect(executions).toBe(0);
  await dashboard.setViewportSize({ width: 400, height: 840 });
  await action.click();
  await expect(modal).toBeVisible();
  await expectContentClearsBorder(modal);
  expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await shoot(dashboard, "force-narrow");
  await modal.getByRole("button", { name: "Permanently remove 2 worktrees" }).click();
  const result = card.getByRole("status").filter({ hasText: "1 removed" });
  await expect(result).toContainText("1 skipped");
  await expect(result).toContainText("1 blocked");
  await expect(result).toContainText("Checkout or owner changed");
  await dashboard.route(base + "history*", route => route.fulfill({ json: { items: [receipt], more: false } }));
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  await dashboard.reload();
  const history = dashboard.getByRole("region", { name: "Cleanup history" });
  await expect(history).toContainText("Force removal");
  await expect(history).toContainText("1 removed");
  await history.scrollIntoViewIfNeeded();
  await shoot(dashboard, "force-history");
  expect(executions).toBe(1);
});

test("record repair preserves the missing submission through restart and publishes only a reviewed copy", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { validReportHtml } = await import("../../test/helpers/archive-fixture.ts");
  const api = daemon.baseURL + "/api";
  for (const id of ["inbox-title-bar", "worktree-cleanup-recovery"]) {
    expect((await dashboard.request.put(api + "/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  const acquire = await dashboard.request.post(api + "/worktrees/manual/acquire", {
    data: { repositoryPath: daemon.repo, label: "repair fixture" },
  });
  expect(acquire.status()).toBe(201);
  const { path, leaseId } = await acquire.json();
  expect(path.startsWith(daemon.home + "/")).toBe(true);
  await daemon.shutdown();
  const now = Date.now();
  const archive = "de23ac16-6931-47cc-9ce8-a655151a6391";
  const report = "docs/reports/notes/report.html";
  const folder = join(daemon.home, "copy");
  const repo = join(folder, "repo-01");
  mkdirSync(join(repo, "docs/reports/notes"), { recursive: true });
  writeFileSync(join(repo, report), validReportHtml());
  const sentinel = join(path, "..", "untouched.txt");
  writeFileSync(sentinel, "preserve");
  git(daemon.repo, "worktree", "remove", "--force", "--force", path);
  withDaemonDb(daemon, db => {
    db.prepare(`INSERT INTO tasks (id,title,intent,kind,agent,repo_root,worktree_path,provider,
      worktree_lease_id,status,created_at,updated_at,dispatched_at,completed_at,outcome)
      VALUES ('notes','Deployment notes','notes','ship','claude',?,?,'mission',?,'done',?,?,?,?,'done')`)
      .run(daemon.repo, path, leaseId, now, now, now, now);
    db.prepare(`UPDATE worktree_slots SET state='quarantined',quarantine_category='state',quarantined_at=?,
      quarantine_reason='prior PID missing',active_owner_kind='task',active_owner_key='notes:0',
      task_claim_lease_id=active_lease_id,task_claim_dispatch=? WHERE active_lease_id=?`).run(now, now, leaseId);
    db.prepare(`INSERT INTO archive_capture_jobs(operation_key,task_id,episode_id,status,producer_id,archive_id,
      report_path,title,summary,files_json,supporting_json,tags_json,repos_json,attempts,created_at,updated_at)
      VALUES ('notes:initial','notes','initial','failed','351ad947-82b3-478a-a5cf-6478ab695737',?,?,
      'Deployment notes','Recovered submission',?,'[]','[]',?,231,?,?)`)
      .run(archive, report, JSON.stringify([report, "notes.txt"].map(path => ({ repoSlot: "repo-01", path }))),
        JSON.stringify([{ slot: "repo-01", label: "notes", root: path, primary: true, head: null }]), now, now);
  });
  await daemon.restart();
  await dashboard.setViewportSize({ width: 1440, height: 960 });
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const repair = card.getByRole("button", { name: "Review record repair" });
  const dialog = dashboard.getByRole("dialog", { name: /Review (record repair|archive recovery)/ });
  // The task checkout and its pool slot are separate cases with one name.
  const closed = card.getByRole("button", { name: "Deployment notes", exact: true, expanded: false });
  await expect(closed).toHaveCount(2);
  await closed.first().click();
  await closed.click();
  await repair.click();
  await expect(dialog.getByText(/Slot .*lease/)).toBeVisible();
  await expectContentClearsBorder(dialog);
  await shoot(dashboard, "repair-review");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await repair.click();
  await dialog.getByRole("button", { name: "Repair record" }).click();
  await expect(repair).toHaveCount(0);
  expect(readFileSync(sentinel, "utf8")).toBe("preserve");
  expect(existsSync(path)).toBe(false);
  const job = () => withDaemonDb(daemon, db => db.prepare(
    "SELECT status,attempts,source_unavailable FROM archive_capture_jobs WHERE archive_id=?").get(archive));
  expect(job()).toEqual({ status: "failed", attempts: 231, source_unavailable: "missing-checkout" });
  expect(withDaemonDb(daemon, db => db.prepare("SELECT worktree_path,worktree_lease_id,outcome FROM tasks WHERE id='notes'").get()))
    .toEqual({ worktree_path: null, worktree_lease_id: null, outcome: "done" });
  await dismissFrom(cardDismiss(card));
  await expect(card).toHaveCount(0);
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  await dashboard.reload();
  const history = dashboard.getByRole("region", { name: "Cleanup history" });
  await expect(history).toContainText("Record repaired. No files deleted.");
  await expect(history).toContainText(archive);
  await expect(history).toContainText("Review archive recovery in Cleanup cases");
  await dashboard.setViewportSize({ width: 390, height: 844 });
  const recovery = dashboard.getByRole("region", { name: "Cleanup cases" }).getByRole("button", { name: "Review archive recovery" });
  await recovery.click();
  await expectContentClearsBorder(dialog);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await recovery.click();
  const select = async () => {
    await dialog.getByLabel("Recovered folder").setInputFiles(folder);
    const confirmation = dialog.getByRole("checkbox");
    await confirmation.hover();
    await expect(dashboard.locator(".tooltip", { hasText: "Confirm the source of the selected files" })).toBeVisible();
    if (process.env.MC_E2E_EVIDENCE === "1") {
      await dashboard.screenshot({ path: `${EVIDENCE}recovery-confirmation.png`, animations: "disabled" });
    }
    await confirmation.check();
    await dialog.getByRole("button", { name: "Review copy" }).click();
  };
  await select();
  await expect(dialog.getByRole("alert")).toContainText("Copy could not be verified");
  expect(job()).toEqual({ status: "failed", attempts: 231, source_unavailable: "missing-checkout" });
  writeFileSync(join(repo, "notes.txt"), "evidence");
  await dashboard.route("**/api/worktrees/inbox-cleanup/preview", route => route.abort("connectionreset"), { times: 1 });
  await select();
  await expect(dialog.getByRole("alert")).toContainText("Could not load the review. Check your connection and try again.");
  await expect(dialog.getByRole("alert")).not.toContainText("Copy could not be verified");
  expect(job()).toEqual({ status: "failed", attempts: 231, source_unavailable: "missing-checkout" });
  await shoot(dashboard, "recovery-request-failed");
  await dialog.getByRole("button", { name: "Review copy" }).click();
  await expect(dialog.getByRole("button", { name: "Publish recovered copy" })).toBeVisible();
  await shoot(dashboard, "archive-recovery-narrow");
  await dialog.getByRole("button", { name: "Publish recovered copy" }).click();
  await expect(history).toContainText("Original submission published and verified.");
  await expect(history).not.toContainText("Review archive recovery in Cleanup cases");
  expect(job()).toEqual({ status: "published", attempts: 231, source_unavailable: null });
  expect(readFileSync(join(repo, report), "utf8")).toBe(validReportHtml());
  await dashboard.setViewportSize({ width: 1440, height: 960 });
  await history.scrollIntoViewIfNeeded();
  await shoot(dashboard, "recovery-history");
});

async function seedLockedCheckout(dashboard: Page, daemon: DaemonHandle) {
  const { api } = await seedMissingCases(dashboard, daemon);
  const base = api + "/worktrees/inbox-cleanup/";
  const acquire = await dashboard.request.post(api + "/worktrees/manual/acquire", {
    data: { repositoryPath: daemon.repo, label: "Index writer" },
  });
  expect(acquire.status()).toBe(201);
  const lease = await acquire.json();
  const lock = git(lease.path, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
  writeFileSync(lock, "fixture writer", { flag: "wx" });
  withDaemonDb(daemon, db => db.prepare(`UPDATE worktree_slots SET state='quarantined',
    quarantine_category='state', quarantine_reason='review slot', quarantined_at=? WHERE active_lease_id=?`)
    .run(Date.now(), lease.leaseId));
  expect((await dashboard.request.post(base + "recheck", { data: {} })).ok()).toBe(true);
  return { base, lock };
}

test("retry controls update the Inbox receipt when history is unavailable", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { base } = await seedLockedCheckout(dashboard, daemon);
  await dashboard.route(base + "history**", route => route.fulfill({ status: 503, json: {} }));
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const check = card.getByRole("button", { name: /^Check selected/ });
  await checkEverything(card);
  await expect(card).toContainText("Retry 1 of 2 · 2 remaining", { timeout: 30_000 });
  await expect(check).toBeDisabled();
  await card.getByRole("button", { name: "Retry now" }).click();
  await expect(card).toContainText("Retry 2 of 2 · 1 remaining", { timeout: 30_000 });
  await card.getByRole("button", { name: "Stop retries" }).click();
  await expect(card).toContainText("Retries stopped");
  await expect(card.getByRole("button", { name: "Retry now" })).toHaveCount(0);
  await expect(check).toBeEnabled();
  await shoot(dashboard, "retry-without-history");
});

test("bounded ordinary Git retries stay on one ask across windows, dismissal and restart", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { lock } = await seedLockedCheckout(dashboard, daemon);
  const peer = await dashboard.context().newPage();
  await peer.goto(daemon.baseURL + "/#/settings/worktrees");
  const history = peer.getByRole("region", { name: "Cleanup history" });
  const badge = (page: Page, n: number) => page.getByRole("button", { name: new RegExp("^Inbox, " + n + " to answer") });
  await expect(badge(peer, 1)).toBeVisible();
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await badge(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await expect(card).toContainText("No Git registration");
  await expect(card).toContainText("Git registration remains");
  await checkEverything(card);
  await expect(card).toContainText("Retry 1 of 2", { timeout: 30_000 });
  await expect(card).toContainText("Git has locked the index");
  await expect(card.getByRole("button", { name: "Force remove selected…" })).toHaveCount(0);
  await expect(history).toContainText("2 blocked");
  await expect(history).toContainText("Retry 1 of 2 · 2 remaining");
  await expect(card.getByRole("button", { name: /^Check selected/ })).toBeDisabled();
  await shoot(dashboard, "retry-first");
  // The retry and the result share one short scroller, so the cases above keep most of the pane.
  const retryTop = (await card.getByText("Retry 1 of 2").boundingBox())!.y;
  const question = (await card.getByRole("textbox").boundingBox())!;
  expect(question.y + question.height - retryTop).toBeLessThan(400);
  await card.getByRole("button", { name: "Retry now" }).press("Enter");
  await expect(history).toContainText("Retry 2 of 2 · 1 remaining", { timeout: 30_000 });
  await expect(badge(peer, 1)).toBeVisible();
  await dashboard.setViewportSize({ width: 400, height: 840 });
  // Too narrow for a dock: at the top of the card the actions wait below the cases.
  await cardDismiss(card).scrollIntoViewIfNeeded();
  await expect(card.getByRole("textbox")).not.toBeInViewport();
  const stop = card.getByRole("button", { name: "Stop retries" });
  await stop.scrollIntoViewIfNeeded();
  await expect(stop).toBeInViewport();
  await expect(card).toContainText("Retry 2 of 2");
  await shoot(dashboard, "retry-narrow");
  await history.getByRole("button", { name: "Stop retries" }).click();
  await expect(card).toContainText("Retries stopped");
  await expect(stop).toHaveCount(0);
  await expect(card.getByRole("button", { name: /^Check selected/ })).toBeEnabled();
  await dismissFrom(cardDismiss(card));
  await expect(badge(peer, 0)).toBeVisible();
  const inbox = dashboard.getByRole("dialog", { name: "Attention inbox" });
  await inbox.getByRole("button", { name: "Close (esc)" }).click();
  await expect(inbox).toHaveCount(0);
  await peer.close();
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  await dashboard.reload();
  await expect(badge(dashboard, 0)).toBeVisible();
  const saved = dashboard.getByRole("region", { name: "Cleanup history" });
  await expect(saved).toContainText("Retries stopped");
  await expect(saved).toContainText("2 recorded checks");
  await expect(saved.getByRole("button", { name: "Retry now" })).toHaveCount(0);
  expect(readFileSync(lock, "utf8")).toBe("fixture writer");
  await saved.getByText("2 recorded checks").click();
  await expect(saved.getByText(/Git has locked the index/).last()).toBeVisible();
  await shoot(dashboard, "retry-history");
});

test("one-click task checkout actions save, dismiss or delete just one linked worktree", async ({ dashboard, daemon }) => {
  test.setTimeout(360_000);
  const api = daemon.baseURL + "/api";
  for (const id of ["inbox-title-bar", "worktree-cleanup-recovery"]) {
    expect((await dashboard.request.put(api + "/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  await daemon.shutdown();
  const root = join(daemon.home, "worktrees");
  mkdirSync(root, { recursive: true });
  const past = Date.now() - 40 * 86_400_000;
  const report = "a".repeat(36 * 1024);
  withDaemonDb(daemon, db => {
    for (const id of ["save-notes", "defer-notes", "discard-notes"]) {
      const path = join(root, id);
      git(daemon.repo, "worktree", "add", "-b", id, path);
      writeFileSync(join(path, "report.html"), report);
      if (id === "discard-notes") {
        writeFileSync(join(path, ".gitignore"), "ignored.txt\nnode_modules/\n");
        mkdirSync(join(path, "node_modules"));
        writeFileSync(join(path, "node_modules", "installed.js"), "installed");
        writeFileSync(join(path, "ignored.txt"), "discard");
      }
      settle(path);
      db.prepare(`INSERT INTO tasks (id, title, intent, kind, agent, repo_root, worktree_path, branch, provider,
        status, created_at, updated_at, completed_at) VALUES (?, ?, ?, 'ship', 'claude', ?, ?, ?, 'git', 'done', ?, ?, ?)`)
        .run(id, id, id, daemon.repo, path, id, past, past, past);
    }
  });
  await daemon.restart();
  await expect.poll(() => withDaemonDb(daemon, db =>
    db.prepare("SELECT task_id FROM task_worktree_retention WHERE task_id LIKE '%-notes'").all().length),
  { timeout: DELETE_MS }).toBe(3);
  await expect.poll(async () => {
    const view = await (await dashboard.request.get(api + "/worktrees")).json();
    return !view.automaticCleanup.running && !!view.automaticCleanup.last;
  }).toBe(true);
  withDaemonDb(daemon, db => db.prepare(`UPDATE task_worktree_retention SET cleanup_state = 'blocked',
    last_error = 'checkout has untracked files', cleanup_due_at = ? WHERE task_id LIKE '%-notes'`).run(past));
  expect((await dashboard.request.post(api + "/worktrees/inbox-cleanup/recheck", { data: {} })).ok()).toBe(true);
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const actions = (id: string) => card.getByRole("group", { name: "Actions for " + id });
  await expect(card).toContainText("save-notes");
  // Closed, a row is one line. Its own actions wait in the details.
  await expect(actions("discard-notes")).toBeHidden();
  for (const id of ["discard-notes", "save-notes"]) await card.getByRole("button", { name: id, exact: true, expanded: false }).click();
  await expect(actions("discard-notes")).toContainText("No backup or undo");
  await expect(actions("discard-notes")).toContainText("Save blocked");
  await expect(actions("discard-notes")).toContainText("node_modules/");
  await expect(actions("discard-notes")).toContainText("ignored.txt");
  expect(readFileSync(join(root, "discard-notes", "ignored.txt"), "utf8")).toBe("discard");
  await dashboard.setViewportSize({ width: 440, height: 850 });
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await actions("discard-notes").scrollIntoViewIfNeeded();
  await shoot(dashboard, "checkout-ignored");
  await actions("discard-notes").getByRole("button", { name: "Delete worktree" }).click();
  await expect.poll(() => existsSync(join(root, "discard-notes")), { timeout: DELETE_MS }).toBe(false);
  await expect(actions("discard-notes")).toHaveCount(0);
  const notice = card.getByRole("status").filter({ hasText: "Branches were kept." });
  await expect(notice).toContainText("Deleted 1 worktree", { timeout: DELETE_MS });
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);

  // Save starts with two cases. A peer clears the other before this window gets its receipt.
  const peer = await dashboard.context().newPage();
  await peer.goto(daemon.baseURL + "/#/fleet");
  await peer.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  await peer.getByRole("button", { name: "defer-notes", exact: true, expanded: false }).click();
  const defer = peer.getByRole("group", { name: "Actions for defer-notes" }).getByRole("button", { name: "Dismiss defer-notes" });
  await expect(defer).toBeVisible();
  await dashboard.route("**/inbox-cleanup/execute", async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await dismissFrom(defer);
    await expect(card).toHaveCount(0);
    await route.fulfill({ response });
  }, { times: 1 });
  await actions("save-notes").getByRole("button", { name: "Save files & remove worktree" }).click();
  const archived = dashboard.getByRole("link", { name: /Local files left in save-notes/ });
  await expect(archived).toHaveAttribute("href", /^#\/scouts\//, { timeout: DELETE_MS });
  await expect(archived).toBeVisible();
  // The corner notice takes clicks even where it overlaps the desktop title bar's drag area.
  await dashboard.evaluate(() => document.documentElement.classList.add("is-desktop"));
  await expect(dashboard.getByRole("status").filter({ has: archived })).toHaveCSS("app-region", "no-drag");
  await dashboard.evaluate(() => document.documentElement.classList.remove("is-desktop"));
  await shoot(dashboard, "checkout-peer-result");
  await peer.close();
  expect(existsSync(join(root, "save-notes"))).toBe(false);
  expect(readFileSync(join(root, "defer-notes", "report.html"), "utf8")).toBe(report);
  for (const id of ["discard-notes", "save-notes"]) expect(git(daemon.repo, "rev-parse", id)).toBeTruthy();
  expect(withDaemonDb(daemon, db => db.prepare("SELECT task_id, status FROM archive_capture_jobs WHERE kind='checkout'").all()))
    .toEqual([{ task_id: "save-notes", status: "published" }]);
});

// A slot can outlive its pool's row, and the card still counts it on Delete. So Delete has to work.
test("a finished task's slot whose pool row is gone is deleted from the card", async ({ dashboard, daemon }) => {
  test.setTimeout(360_000);
  const api = daemon.baseURL + "/api";
  for (const id of ["inbox-title-bar", "worktree-cleanup-recovery"]) {
    expect((await dashboard.request.put(api + "/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  const acquired = await dashboard.request.post(api + "/worktrees/manual/acquire", {
    data: { repositoryPath: daemon.repo, label: "lost pool fixture" },
  });
  expect(acquired.status()).toBe(201);
  const { path, leaseId } = await acquired.json();
  expect(path.startsWith(daemon.home + "/")).toBe(true);
  await daemon.shutdown();
  const now = Date.now();
  withDaemonDb(daemon, db => {
    db.prepare(`INSERT INTO tasks (id,title,intent,kind,agent,repo_root,worktree_path,provider,
      worktree_lease_id,status,created_at,updated_at,dispatched_at,completed_at,outcome)
      VALUES ('orphan-notes','Orphan notes','notes','ship','claude',?,?,'mission',?,'done',?,?,?,?,'done')`)
      .run(daemon.repo, path, leaseId, now, now, now, now);
    db.prepare(`UPDATE worktree_slots SET active_owner_kind='task',active_owner_key='orphan-notes:0',
      task_claim_lease_id=active_lease_id,task_claim_dispatch=? WHERE active_lease_id=?`).run(now, leaseId);
    db.prepare("DELETE FROM worktree_pools WHERE id = (SELECT pool_id FROM worktree_slots WHERE path=?)").run(path);
  });
  await daemon.restart();
  await expect.poll(async () => {
    const view = await (await dashboard.request.get(api + "/worktrees")).json();
    return !view.automaticCleanup.running && !!view.automaticCleanup.last &&
      !!withDaemonDb(daemon, db => db.prepare("SELECT 1 FROM task_worktree_retention WHERE task_id='orphan-notes'").get());
  }, { timeout: 150_000 }).toBe(true);
  withDaemonDb(daemon, db => db.prepare(`UPDATE task_worktree_retention SET cleanup_state='blocked',
    last_error='checkout has untracked files',cleanup_due_at=? WHERE task_id='orphan-notes'`).run(now - 1));
  expect((await dashboard.request.post(api + "/worktrees/inbox-cleanup/recheck", { data: {} })).ok()).toBe(true);
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await card.getByRole("button", { name: "Delete all (1)" }).click();
  await expect(card).toHaveCount(0, { timeout: DELETE_MS });
  expect(existsSync(path)).toBe(false);
  expect(withDaemonDb(daemon, db => db.prepare("SELECT 1 FROM worktree_slots WHERE path=?").get(path))).toBeUndefined();
});

// Delete releases the task's lease before the files go. A removal that then fails has to stay on
// the task's row, with its reason, and go on the second try.
test("a Delete that fails part way keeps its row, says why, and Try again finishes it", async ({ dashboard, daemon }) => {
  test.setTimeout(480_000);
  const api = daemon.baseURL + "/api";
  for (const id of ["inbox-title-bar", "worktree-cleanup-recovery"]) {
    expect((await dashboard.request.put(api + "/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  const acquired = await dashboard.request.post(api + "/worktrees/manual/acquire", {
    data: { repositoryPath: daemon.repo, label: "stuck folder fixture" },
  });
  expect(acquired.status()).toBe(201);
  const { path, leaseId } = await acquired.json();
  expect(path.startsWith(daemon.home + "/")).toBe(true);
  await daemon.shutdown();
  const now = Date.now();
  withDaemonDb(daemon, db => {
    db.prepare(`INSERT INTO tasks (id,title,intent,kind,agent,repo_root,worktree_path,provider,
      worktree_lease_id,status,created_at,updated_at,dispatched_at,completed_at,outcome)
      VALUES ('stuck-notes','Stuck notes','notes','ship','claude',?,?,'mission',?,'done',?,?,?,?,'done')`)
      .run(daemon.repo, path, leaseId, now, now, now, now);
    db.prepare(`UPDATE worktree_slots SET active_owner_kind='task',active_owner_key='stuck-notes:0',
      task_claim_lease_id=active_lease_id,task_claim_dispatch=? WHERE active_lease_id=?`).run(now, leaseId);
  });
  // Three folders with no task sit beside it: a plain one, one Git still registers, and one whose
  // repository is gone. A failed delete of the last takes the .git file that says so.
  const root = join(daemon.home, "worktrees");
  mkdirSync(root, { recursive: true });
  const loose = join(root, "half-loose");
  mkdirSync(loose);
  writeFileSync(join(loose, "draft.txt"), "draft");
  const linked = join(root, "half-linked");
  git(daemon.repo, "worktree", "add", "-b", "half-linked", linked);
  writeFileSync(join(linked, "notes.txt"), "only here");
  const orphan = join(root, "half-orphan");
  mkdirSync(orphan);
  writeFileSync(join(orphan, ".git"), "gitdir: /nonexistent-old-clone/.git/worktrees/half-orphan\n");
  // Nothing can be removed from these folders, as with a root-owned folder left by a container.
  const stuck = [path, loose, linked, orphan].map(folder => join(folder, "stuck"));
  for (const folder of stuck) {
    mkdirSync(folder);
    writeFileSync(join(folder, "kept.txt"), "kept");
    chmodSync(folder, 0o500);
  }
  for (const folder of [loose, linked, orphan]) settle(folder);
  try {
    await daemon.restart();
    await expect.poll(async () => {
      const view = await (await dashboard.request.get(api + "/worktrees")).json();
      return !view.automaticCleanup.running && !!view.automaticCleanup.last &&
        !!withDaemonDb(daemon, db => db.prepare("SELECT 1 FROM task_worktree_retention WHERE task_id='stuck-notes'").get());
    }, { timeout: 150_000 }).toBe(true);
    withDaemonDb(daemon, db => db.prepare(`UPDATE task_worktree_retention SET cleanup_state='blocked',
      last_error='checkout has untracked files',cleanup_due_at=? WHERE task_id='stuck-notes'`).run(now - 1));
    expect((await dashboard.request.post(api + "/worktrees/inbox-cleanup/recheck", { data: {} })).ok()).toBe(true);
    await dashboard.setViewportSize({ width: 1400, height: 960 });
    await dashboard.goto(daemon.baseURL + "/#/fleet");
    await inboxMark(dashboard, 1).click();
    const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
    const rows = ["Stuck notes", "half-loose", "half-linked", "half-orphan"].map(name =>
      card.getByRole("row").filter({ has: dashboard.getByRole("button", { name, exact: true }) }));
    await card.getByRole("button", { name: "Delete all (4)" }).click();
    for (const row of rows) {
      await expect(row).toContainText(/May be partly deleted: .*(Permission denied|EACCES)/, { timeout: 120_000 });
    }
    // Try again waits for the whole batch to finish.
    for (const row of rows) await expect(row.getByRole("button", { name: "Try again" })).toBeEnabled({ timeout: 120_000 });
    // Removal had started: the files outside the stuck folder are gone, and it says so.
    expect(existsSync(join(loose, "draft.txt"))).toBe(false);
    expect(existsSync(join(orphan, ".git"))).toBe(false);
    for (const folder of stuck) expect(existsSync(join(folder, "kept.txt"))).toBe(true);
    await shoot(dashboard, "delete-failed-partial-rows");

    // A second try refused before it removes anything does not undo what the first removed.
    const holder = spawn("sleep", ["600"], { cwd: loose, stdio: "ignore" });
    const exited = new Promise(resolve => holder.once("exit", resolve));
    try {
      await rows[1]!.getByRole("button", { name: "Try again" }).click();
      await expect(rows[1]!).toContainText(/May be partly deleted: .*(in use|process)/, { timeout: 120_000 });
      await expect(card).toContainText("1 may be partly deleted");
      await expect(rows[1]!.getByRole("button", { name: "Try again" })).toBeEnabled({ timeout: 120_000 });
    } finally {
      holder.kill();
      await exited;
    }

    // Once nothing blocks them, the background sweep may archive a plain folder and take its row
    // before the click does. Report only, so Try again is what removes each one.
    expect((await dashboard.request.put(api + "/worktrees/config",
      { data: { automaticCleanup: { mode: "dry-run" } } })).ok()).toBe(true);
    for (const folder of stuck) chmodSync(folder, 0o700);
    for (const row of rows) {
      await row.getByRole("button", { name: "Try again" }).click();
      await expect(row).toHaveCount(0, { timeout: 120_000 });
    }
    await expect(card).toHaveCount(0, { timeout: DELETE_MS });
    for (const folder of [path, loose, linked, orphan]) expect(existsSync(folder)).toBe(false);
  } finally {
    for (const folder of stuck) if (existsSync(folder)) chmodSync(folder, 0o700);
  }
});

test("one-click pool save returns capacity and links the verified local report after Inbox closes", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { checkoutRegistration } = await import("../../src/server/worktrees/registration.ts");
  const api = daemon.baseURL + "/api";
  for (const id of ["inbox-title-bar", "worktree-cleanup-recovery"]) {
    expect((await dashboard.request.put(api + "/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  const acquired = await dashboard.request.post(api + "/worktrees/manual/acquire", {
    data: { repositoryPath: daemon.repo, label: "return fixture" },
  });
  expect(acquired.status()).toBe(201);
  const { path, leaseId } = await acquired.json();
  expect(path.startsWith(daemon.home + "/")).toBe(true);
  await daemon.shutdown();
  git(path, "switch", "-c", "pool-notes");
  const registration = checkoutRegistration(path, git(daemon.repo, "rev-parse", "--absolute-git-dir"));
  expect(registration).toBeTruthy();
  const now = Date.now();
  const report = join(path, "report.html");
  writeFileSync(report, "a".repeat(36 * 1024));
  withDaemonDb(daemon, db => {
    db.prepare(`INSERT INTO tasks (id,title,intent,kind,agent,repo_root,worktree_path,provider,branch,
      worktree_lease_id,status,created_at,updated_at,dispatched_at,completed_at,outcome)
      VALUES ('pool-notes','Pool notes','notes','ship','claude',?,?,'mission','pool-notes',?,'done',?,?,?,?,'done')`)
      .run(daemon.repo, path, leaseId, now, now, now, now);
    db.prepare(`UPDATE worktree_slots SET active_owner_kind='task',active_owner_key='pool-notes:0',
      task_claim_lease_id=active_lease_id,task_claim_dispatch=?,terminal_registration=? WHERE active_lease_id=?`)
      .run(now, registration, leaseId);
  });
  await daemon.restart();
  await expect.poll(async () => {
    const view = await (await dashboard.request.get(api + "/worktrees")).json();
    return !view.automaticCleanup.running && !!view.automaticCleanup.last &&
      !!withDaemonDb(daemon, db => db.prepare("SELECT 1 FROM task_worktree_retention WHERE task_id='pool-notes'").get());
  }, { timeout: 60_000 }).toBe(true);
  withDaemonDb(daemon, db => db.prepare(`UPDATE task_worktree_retention SET cleanup_state='blocked',
    last_error='checkout has untracked files',cleanup_due_at=? WHERE task_id='pool-notes'`).run(now - 1));
  await dispatch(daemon, "Keyboard fixture");
  expect((await dashboard.request.post(api + "/worktrees/inbox-cleanup/recheck", { data: {} })).ok()).toBe(true);
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.locator("button.rail-row", { hasText: "Keyboard fixture" }).first().click();
  await expect(dashboard.locator(".cdetail")).toBeVisible();
  await dashboard.getByRole("button", { name: /^Inbox, 1 to answer/ }).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const save = card.getByRole("button", { name: "Save files & free slot" });
  await card.getByRole("button", { name: "Pool notes", exact: true, expanded: false }).first().click();
  await expect(save).toBeVisible();
  await expect(card.getByRole("button", { name: /Force remove selected/ })).toHaveCount(0);
  await shoot(dashboard, "checkout-pool");
  await save.click();
  const link = dashboard.getByRole("link", { name: /Local files left in Pool notes/ });
  // Saving reads, archives and returns the slot, which takes well over 30s on a busy machine.
  await expect(link).toBeVisible({ timeout: DELETE_MS });
  await expect(card).toHaveCount(0);
  expect(existsSync(report)).toBe(false);
  expect(withDaemonDb(daemon, db => db.prepare("SELECT state, active_lease_id FROM worktree_slots WHERE path=?").get(path)))
    .toEqual({ state: "available", active_lease_id: null });
  await dashboard.getByRole("dialog", { name: "Attention inbox" }).getByRole("button", { name: "Close (esc)" }).click();
  await link.focus();
  await dashboard.keyboard.press("Tab");
  await expect(dashboard.getByRole("status").filter({ has: link }).getByRole("button", { name: "Dismiss" })).toBeFocused();
  await shoot(dashboard, "checkout-keyboard");
  await dashboard.keyboard.press("Shift+Tab");
  await expect(link).toBeFocused();
  await link.hover();
  await expect(dashboard.locator(".tooltip", { hasText: "Open the saved files in Archives" })).toBeVisible();
  await link.click();
  await expect(dashboard).toHaveURL(/#\/scouts\//);
  await expect(dashboard.getByRole("dialog", { name: "Attention inbox" })).toHaveCount(0);
  await expect(dashboard.getByText("Local files", { exact: true })).toBeVisible();
  await expect(dashboard.getByText(/report missing/)).toHaveCount(0);
  await expect(dashboard.getByRole("button", { name: /report.html.*36 KiB/ })).toBeVisible();
  const download = await dashboard.getByRole("link", { name: "Download" }).getAttribute("href");
  expect((await (await dashboard.request.get(daemon.baseURL + download)).body()).toString()).toBe("a".repeat(36 * 1024));
});

/** Finished tasks whose one-off checkouts still hold files, plus a leftover folder with no task. */
async function seedFinishedCheckouts(
  dashboard: Page, daemon: DaemonHandle, ids: string[], titleBar = true,
  prepare?: (db: Parameters<Parameters<typeof withDaemonDb>[1]>[0], root: string) => void,
) {
  const api = daemon.baseURL + "/api";
  for (const id of ["worktree-cleanup-recovery", ...(titleBar ? ["inbox-title-bar"] : [])]) {
    expect((await dashboard.request.put(api + "/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  await daemon.shutdown();
  const root = join(daemon.home, "worktrees");
  mkdirSync(root, { recursive: true });
  const past = Date.now() - 40 * 86_400_000;
  withDaemonDb(daemon, db => {
    for (const id of ids) {
      const path = join(root, id);
      git(daemon.repo, "worktree", "add", "-b", id, path);
      writeFileSync(join(path, "notes.txt"), "only here");
      settle(path);
      db.prepare(`INSERT INTO tasks (id, title, intent, kind, agent, repo_root, worktree_path, branch, provider,
        status, created_at, updated_at, completed_at) VALUES (?, ?, ?, 'ship', 'claude', ?, ?, ?, 'git', 'done', ?, ?, ?)`)
        .run(id, id, id, daemon.repo, path, id, past, past, past);
    }
    prepare?.(db, root);
  });
  const leftover = join(root, "loose-folder");
  mkdirSync(leftover);
  writeFileSync(join(leftover, "draft.txt"), "keep");
  settle(leftover);
  await daemon.restart();
  await expect.poll(() => withDaemonDb(daemon, db =>
    db.prepare("SELECT task_id FROM task_worktree_retention").all().length), { timeout: 60_000 }).toBe(ids.length);
  await expect.poll(async () => {
    const view = (await (await dashboard.request.get(api + "/worktrees")).json()).automaticCleanup;
    return !view.running && !!view.last;
  }, { timeout: 60_000 }).toBe(true);
  withDaemonDb(daemon, db => db.prepare(`UPDATE task_worktree_retention SET cleanup_state = 'blocked',
    last_error = 'checkout has untracked files', cleanup_due_at = ?`).run(past));
  const recheck = async () =>
    expect((await dashboard.request.post(api + "/worktrees/inbox-cleanup/recheck", { data: {} })).ok()).toBe(true);
  await recheck();
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.reload();
  await expect(titleBar ? inboxMark(dashboard, 1) : inboxCount(dashboard)).toBeVisible();
  return { root, leftover, recheck };
}

/** The Inbox opener while `inbox-title-bar` is off. */
const inboxCount = (page: Page) => page.getByRole("button", { name: /^1\s*to answer/ });
const inboxMark = (page: Page, count: number) => page.getByRole("button", { name: new RegExp("^Inbox, " + count + " to answer") });

// One click deletes what each button counted. A worktree that changed, or that a process is working
// in, is refused: its own row says why and offers to try again, and the rest still go.
test("Select all then Delete selected, and Delete all, delete in one click each, and a refused row says why", async ({ dashboard, daemon }) => {
  test.setTimeout(360_000);
  const ids = ["alpha-notes", "beta-notes", "gamma-notes", "delta-notes"];
  const { root, leftover, recheck } = await seedFinishedCheckouts(dashboard, daemon, ids);
  const gone = (id: string) => !existsSync(join(root, id));
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const row = (id: string) => card.getByRole("row").filter({ has: dashboard.getByRole("button", { name: id, exact: true }) });
  await expect(card.getByRole("button", { name: /Check all/ })).toHaveCount(0);
  for (const id of ids) await expect(row(id)).toContainText("1 local file is only here");
  await expect(row("alpha-notes").getByRole("cell", { name: /^(Size unknown|[\d.]+ \w+)$/ })).toHaveCount(1);
  await expect(card).toContainText("Delete removes the worktree and its local files right away, ignored files included, with no undo. Branches stay.");
  // Nothing is selected, so nothing acts on a selection yet.
  await expect(card.getByRole("button", { name: /^(Check|Dismiss|Delete) selected/ })).toHaveCount(0);
  await expect(card.getByText(/^Check looks again/)).toHaveCount(0);
  await shoot(dashboard, "compact-idle");

  await card.getByRole("button", { name: "Select all (5)" }).click();
  await expect(card.getByRole("checkbox", { checked: true })).toHaveCount(5);
  await expect(card.getByText("Check looks again for local files, unpushed commits and running tasks. It changes nothing.")).toBeVisible();
  await expect(card.getByRole("button", { name: "Delete selected (5)" })).toBeEnabled();
  await shoot(dashboard, "compact-selected");
  await card.getByRole("button", { name: "Clear selection" }).click();
  await expect(card.getByRole("checkbox", { checked: true })).toHaveCount(0);

  // What each click asks the daemon to delete: never more than its button counted.
  const asked: string[] = [];
  dashboard.on("request", request => {
    if (!request.url().endsWith("/inbox-cleanup/preview")) return;
    const body = request.postDataJSON() as { action: string; targets: { id: string }[] };
    if (body.action === "delete") asked.push(...body.targets.map(target => target.id));
  });
  // A selection deletes only itself, on one click, with no dialog.
  await card.getByRole("checkbox", { name: "Select alpha-notes for inspection or dismissal" }).check();
  await card.getByRole("checkbox", { name: "Select loose-folder for inspection or dismissal" }).check();
  await card.getByRole("button", { name: "Delete selected (2)" }).click();
  const line = card.getByRole("status").filter({ hasText: /Deleted \d+ worktrees?/ });
  await expect(line).toContainText("Deleted 2 worktrees", { timeout: DELETE_MS });
  await expect(line).toContainText("Branches were kept.");
  expect(asked).toHaveLength(2);
  expect(ids.map(gone)).toEqual([true, false, false, false]);
  expect(existsSync(leftover)).toBe(false);
  await expect(row("alpha-notes")).toHaveCount(0);
  // A status notice: a click anywhere on it hides it.
  await line.click({ position: { x: 6, y: 6 } });
  await expect(line).toHaveCount(0);

  // One worktree changes after the click's list is frozen, and a process is working in another.
  const holder = spawn("sleep", ["600"], { cwd: join(root, "delta-notes"), stdio: "ignore" });
  const exited = new Promise(resolve => holder.once("exit", resolve));
  try {
    await dashboard.route("**/inbox-cleanup/preview", async route => {
      if (route.request().postDataJSON().action === "delete") writeFileSync(join(root, "beta-notes", "late.txt"), "just written");
      await route.continue();
    }, { times: 1 });
    await card.getByRole("button", { name: "Delete all (3)" }).click();
    await expect(line).toContainText("Deleted 1 worktree", { timeout: DELETE_MS });
    await expect(line).toContainText("2 were not deleted. Each row gives its reason.");
    await expect(row("beta-notes")).toContainText("Not deleted: Checkout or owner changed. Review the current case.");
    await expect(row("delta-notes")).toContainText("Not deleted: this folder is in use by");
    await expect(row("delta-notes")).toContainText("sleep");
    expect(new Set(asked).size).toBe(5);
    expect(asked).toHaveLength(5);
    expect(["beta-notes", "gamma-notes", "delta-notes"].map(gone)).toEqual([false, true, false]);
    // The corner pop-up does not list what failed.
    await expect(dashboard.getByRole("status").filter({ hasText: "Not deleted:" })).toHaveCount(0);
    await shoot(dashboard, "delete-refused");
  } finally {
    holder.kill();
  }
  await exited;

  // Try again deletes that one, on one click.
  await row("delta-notes").getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => gone("delta-notes"), { timeout: DELETE_MS }).toBe(true);
  await expect(line).toContainText("Deleted 1 worktree", { timeout: DELETE_MS });
  await recheck();
  await expect(row("beta-notes")).toContainText("2 local files are only here");
  await row("beta-notes").getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => gone("beta-notes"), { timeout: DELETE_MS }).toBe(true);
  for (const id of ids) expect(git(daemon.repo, "rev-parse", id)).toBeTruthy();
});

test("a Delete the daemon cannot prepare says the daemon's reason on its row, with Try again", async ({ dashboard, daemon }) => {
  test.setTimeout(360_000);
  const { root } = await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes"]);
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const row = card.getByRole("row").filter({ has: dashboard.getByRole("button", { name: "alpha-notes", exact: true }) });
  await dashboard.route("**/inbox-cleanup/preview",
    route => route.fulfill({ status: 503, json: { error: "database is locked", code: "unavailable" } }), { times: 1 });
  await card.getByRole("checkbox", { name: "Select alpha-notes for inspection or dismissal" }).check();
  await card.getByRole("button", { name: "Delete selected (1)" }).click();
  await expect(row).toContainText("Not deleted: database is locked.");
  await shoot(dashboard, "delete-failed-reason");
  expect(existsSync(join(root, "alpha-notes"))).toBe(true);
  await row.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => existsSync(join(root, "alpha-notes")), { timeout: DELETE_MS }).toBe(false);
});

// A Git lock says "keep this checkout". The card's one-click Delete honors it on a leftover folder
// with no task, as on every other row, and the row says why.
test("Delete keeps a leftover checkout Git has locked and says so on its row", async ({ dashboard, daemon }) => {
  test.setTimeout(360_000);
  const { root } = await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes"], true, (_, folder) => {
    const locked = join(folder, "locked-folder");
    git(daemon.repo, "worktree", "add", "-b", "locked-folder", locked);
    writeFileSync(join(locked, "notes.txt"), "kept for later");
    git(daemon.repo, "worktree", "lock", locked);
    settle(locked);
  });
  const locked = join(root, "locked-folder");
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const row = card.getByRole("row").filter({ has: dashboard.getByRole("button", { name: "locked-folder", exact: true }) });
  await card.getByRole("checkbox", { name: "Select locked-folder for inspection or dismissal" }).check();
  await card.getByRole("button", { name: "Delete selected (1)" }).click();
  await expect(row).toContainText("Not deleted: Git has this checkout locked.", { timeout: DELETE_MS });
  await expect(row.getByRole("button", { name: "Try again" })).toBeVisible();
  expect(existsSync(join(locked, "notes.txt"))).toBe(true);
  expect(git(daemon.repo, "worktree", "list", "--porcelain")).toContain("locked");
  await shoot(dashboard, "delete-locked-leftover");
});

test("Delete selected removes only what the operator ticked, and a closed Inbox does not lose the batch", async ({ dashboard, daemon }) => {
  test.setTimeout(360_000);
  const { root, recheck } = await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes", "beta-notes", "late-notes"]);
  const flag = async (id: string, error: string | null) => {
    withDaemonDb(daemon, db => db.prepare("UPDATE task_worktree_retention SET last_error = ? WHERE task_id = ?").run(error, id));
    await recheck();
  };
  await flag("late-notes", null);
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const box = (id: string) => card.getByRole("checkbox", { name: `Select ${id} for inspection or dismissal` });
  await expect(box("beta-notes")).toBeVisible();
  await expect(box("late-notes")).toHaveCount(0);
  await expect(card.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await box("alpha-notes").check();

  // A finished worktree flagged while the card is open arrives unticked and outside the selection.
  await flag("late-notes", "checkout has untracked files");
  await expect(box("late-notes")).toBeVisible();
  await expect(box("late-notes")).not.toBeChecked();
  await expect(card.getByRole("checkbox", { checked: true })).toHaveCount(1);
  await shoot(dashboard, "arrived-unticked");

  // Hold the delete at its first request, and leave the card while it runs.
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await dashboard.route("**/inbox-cleanup/preview", async route => { await held; await route.continue(); }, { times: 1 });
  await card.getByRole("button", { name: "Delete selected (1)" }).click();
  await expect(card.getByRole("status").filter({ hasText: "Deleting 1 of 1 worktree…" })).toBeVisible();
  await dashboard.getByRole("dialog", { name: "Attention inbox" }).getByRole("button", { name: "Close (esc)" }).click();
  await expect(card).toHaveCount(0);
  await inboxMark(dashboard, 1).click();
  await expect(card.getByRole("status").filter({ hasText: "Deleting 1 of 1 worktree…" })).toBeVisible();
  await expect(card.getByRole("button", { name: /^Delete all/ })).toBeDisabled();
  // A question would inspect the worktrees being removed, so it waits for the batch too.
  const ask = card.getByRole("textbox", { name: "Ask a question about these worktrees (optional)" });
  await expect(ask).toBeDisabled();
  await expect(card.getByRole("button", { name: "Respond with question" })).toBeDisabled();
  await shoot(dashboard, "delete-reopened");
  release();
  await expect(dashboard.getByRole("status").filter({ hasText: "Branches were kept." })).toContainText("Deleted 1 worktree", { timeout: DELETE_MS });
  await expect(card.getByRole("button", { name: /^Delete all/ })).toBeEnabled();
  await expect(ask).toBeEnabled();
  expect(["alpha-notes", "beta-notes", "late-notes"].map(id => existsSync(join(root, id)))).toEqual([false, true, true]);
});

// The line under each row is the only warning, so it names a commit that no branch would keep, and
// a detached HEAD alone does not make one.
test("a finished worktree whose unpushed commit is on no branch says so, and Delete all takes it", async ({ dashboard, daemon }) => {
  test.setTimeout(360_000);
  const { root, recheck } = await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes", "beta-notes", "gamma-notes"]);
  // Each message differs: identical commits made in one second would be one commit, held by a branch.
  const commit = (id: string) => {
    git(join(root, id), "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "unpushed work in " + id);
    return git(join(root, id), "rev-parse", "HEAD");
  };
  const kept = commit("alpha-notes");
  git(join(root, "beta-notes"), "switch", "--detach");
  commit("beta-notes");
  // Detached, on a commit its branch still holds.
  const held = commit("gamma-notes");
  git(join(root, "gamma-notes"), "switch", "--detach");
  await recheck();
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const row = (id: string) => card.getByRole("row").filter({ has: dashboard.getByRole("button", { name: id, exact: true }) });
  await expect(row("alpha-notes")).toContainText("1 local file is only here. 1 unpushed commit stays on its branch");
  await expect(row("beta-notes")).toContainText("1 local file and 1 unpushed commit are only here");
  await expect(row("gamma-notes")).toContainText("1 local file is only here. 1 unpushed commit stays on its branch");
  await shoot(dashboard, "detached-warning");
  await card.getByRole("button", { name: "Delete all (4)" }).click();
  await expect(card).toHaveCount(0, { timeout: DELETE_MS });
  // With the card gone, the count moves to the corner.
  const notice = dashboard.getByRole("status").filter({ hasText: "Branches were kept." });
  await expect(notice).toContainText("Deleted 4 worktrees");
  expect(["alpha-notes", "beta-notes", "gamma-notes"].map(id => existsSync(join(root, id)))).toEqual([false, false, false]);
  expect(git(daemon.repo, "rev-parse", "alpha-notes").trim()).toBe(kept.trim());
  expect(git(daemon.repo, "rev-parse", "gamma-notes").trim()).toBe(held.trim());
});

// An ignored file with no other copy is lost by a Delete, so the row says so before the click.
// Build output alone stays a quiet line, and so does a file the main checkout also holds.
test("a finished worktree with ignored files of its own warns about them, and build output does not", async ({ dashboard, daemon }) => {
  test.setTimeout(360_000);
  const { root, recheck } = await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes", "beta-notes", "gamma-notes"]);
  writeFileSync(join(daemon.repo, "notes.txt"), readFileSync(join(root, "gamma-notes", "notes.txt")));
  writeFileSync(join(daemon.repo, ".git", "info", "exclude"), "node_modules/\n.evidence/\n");
  const put = (id: string, folder: string) => {
    mkdirSync(join(root, id, folder), { recursive: true });
    writeFileSync(join(root, id, folder, "file.txt"), "ignored");
  };
  for (const id of ["alpha-notes", "beta-notes"]) {
    rmSync(join(root, id, "notes.txt"));
    put(id, "node_modules");
  }
  put("alpha-notes", ".evidence");
  await recheck();
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const row = (id: string) => card.getByRole("row").filter({ has: dashboard.getByRole("button", { name: id, exact: true }) });
  await expect(row("alpha-notes")).toContainText("Ignored .evidence/ may be only here");
  await expect(row("beta-notes")).toContainText("Only ignored files, like node_modules/");
  await expect(row("beta-notes")).not.toContainText("only here");
  await expect(row("gamma-notes")).toContainText("Nothing is only here");
  await shoot(dashboard, "ignored-warning");
});

// Delete covers a checkout that left its task's branch. Save cannot keep what is on another branch,
// so only Save waits until the checkout is back.
test("a worktree off its task's branch can be deleted, and only Save waits until it is back", async ({ dashboard, daemon }) => {
  test.setTimeout(360_000);
  const { root, recheck } = await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes", "beta-notes"]);
  git(join(root, "beta-notes"), "switch", "--detach");
  await recheck();
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await expect(card.getByRole("button", { name: "Delete all (3)" })).toBeEnabled();
  await card.getByRole("button", { name: "beta-notes", exact: true, expanded: false }).click();
  const actions = card.getByRole("group", { name: "Actions for beta-notes" });
  const save = actions.getByRole("button", { name: "Save files & remove worktree" });
  await expect(card).toContainText("Not on its task’s branch. Switch the checkout back to that branch, then check again.");
  await expect(save).toHaveCount(0);
  await expect(actions.getByRole("button", { name: "Delete worktree" })).toBeEnabled();
  await shoot(dashboard, "off-branch");
  git(join(root, "beta-notes"), "switch", "beta-notes");
  await recheck();
  await expect(save).toBeEnabled();
  git(join(root, "beta-notes"), "switch", "--detach");
  await recheck();
  await expect(save).toHaveCount(0);
  await actions.getByRole("button", { name: "Delete worktree" }).click();
  await expect.poll(() => existsSync(join(root, "beta-notes")), { timeout: DELETE_MS }).toBe(false);
  expect(existsSync(join(root, "alpha-notes"))).toBe(true);
});

// The card asks one question first: did this code ship? The answer comes from the pull request
// records that outlive a session, and each group deletes exactly its own rows.
test("the card groups finished worktrees by whether their pull request merged, and each group deletes its own", async ({ dashboard, daemon }) => {
  test.setTimeout(480_000);
  const pull = (number: number) => "https://github.com/example/repo/pull/" + number;
  const ids = ["shipped-notes", "open-notes", "plain-notes", "stopped-notes", "vanished-notes"];
  const { root, recheck } = await seedFinishedCheckouts(dashboard, daemon, ids, true, db => {
    const at = Date.now() - 40 * 86_400_000;
    for (const [id, number, mergedAt] of [["shipped-notes", 101, at], ["open-notes", 102, null]] as const) {
      db.prepare(`INSERT INTO task_outcomes (id, task_id, completed_at, repo_root, task_title, task_kind, reason,
        work_pr_url, work_merged_at, recorded_at, updated_at) VALUES (?, ?, ?, ?, ?, 'ship', 'retro-pending', ?, ?, ?, ?)`)
        .run("outcome-" + id, id, at, daemon.repo, id, pull(number), mergedAt, at, at);
    }
    db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id IN ('stopped-notes', 'vanished-notes')").run();
  });
  rmSync(join(root, "vanished-notes"), { recursive: true });
  await recheck();
  await dashboard.setViewportSize({ width: 1400, height: 1100 });
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const row = (id: string) => card.getByRole("row").filter({ has: dashboard.getByRole("button", { name: id, exact: true }) });
  const groups = card.getByRole("rowheader");
  await expect(groups).toHaveText([
    /Shipped.*1.*The pull request merged\..*Delete shipped \(1\)/,
    /Finished without a merged PR.*3.*Check these before you delete them\..*Delete these \(3\)/,
    /Stopped.*2.*Cancelled or failed\..*Delete these \(2\)/,
  ]);
  await expect(row("shipped-notes").getByRole("link", { name: "PR #101 merged" })).toHaveAttribute("href", pull(101));
  await expect(row("open-notes").getByRole("link", { name: "PR #102 open" })).toHaveAttribute("href", pull(102));
  await expect(row("plain-notes")).toContainText("No PR");
  await expect(row("stopped-notes")).toContainText("No PR");
  await expect(row("loose-folder")).toContainText("Unowned · Leftover");
  await expect(row("vanished-notes")).toContainText("Checkout missing");
  // What exists nowhere else is on every row without opening it.
  for (const id of ["shipped-notes", "open-notes", "plain-notes", "stopped-notes"]) {
    await expect(row(id)).toContainText("1 local file is only here");
  }
  // A folder with no Git repository counts its files and says the count may not be all.
  await expect(row("loose-folder")).toContainText("1 local file is only here. Couldn’t check for other local work");
  await expect(card.getByRole("button", { name: "Delete all (6)" })).toBeEnabled();
  await shoot(dashboard, "shipped-groups");

  // A removal can outlast every other request: it waits behind a sweep, then deletes a large checkout.
  // Held here for longer than those get, it still reports what happened and not an unknown outcome.
  await dashboard.route("**/inbox-cleanup/execute", async route => {
    await new Promise(resolve => setTimeout(resolve, 16_000));
    await route.continue();
  }, { times: 1 });
  await card.getByRole("button", { name: "Delete shipped (1)" }).click();
  await expect(card.getByRole("status").filter({ hasText: "Deleted 1 worktree" })).toContainText("Branches were kept.", { timeout: DELETE_MS });
  await expect(groups).toHaveText([/Finished without a merged PR/, /Stopped/]);
  expect(ids.map(id => existsSync(join(root, id)))).toEqual([false, true, true, true, false]);
  await shoot(dashboard, "shipped-deleted");

  await card.getByRole("button", { name: "Delete these (2)" }).click();
  await expect(card.getByRole("status").filter({ hasText: "Deleted 2 worktrees" })).toContainText("Branches were kept.", { timeout: DELETE_MS });
  await expect(groups).toHaveText([/Finished without a merged PR/]);
  await expect(card.getByRole("button", { name: "Delete all (3)" })).toBeEnabled();
  expect(ids.map(id => existsSync(join(root, id)))).toEqual([false, true, true, false, false]);

  // The unmerged group's own button takes its rows, the leftover folder with no task among them.
  await card.getByRole("button", { name: "Delete these (3)" }).click();
  await expect(card).toHaveCount(0, { timeout: DELETE_MS });
  expect([...ids, "loose-folder"].map(id => existsSync(join(root, id)))).toEqual([false, false, false, false, false, false]);
  for (const id of ids) expect(git(daemon.repo, "rev-parse", id)).toBeTruthy();
});

test("Until something changes hides every worktree the card counts, not only the page it lists", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const total = WORKTREE_CLEANUP_ISSUE_LIMIT + 2;
  seedInterruptedMoves(daemon, Array.from({ length: total }, (_, i) => "held-folder-" + i));
  for (const id of ["inbox-title-bar", "worktree-cleanup-recovery"]) {
    expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await dashboard.reload();
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await expect(card).toContainText(`Showing ${WORKTREE_CLEANUP_ISSUE_LIMIT} of ${total}.`);
  // A page that cannot be read dismisses nothing and says so.
  await dashboard.route("**/inbox-cleanup/cases?offset=" + WORKTREE_CLEANUP_ISSUE_LIMIT, route => route.fulfill({ status: 500, json: {} }), { times: 1 });
  await dismissFrom(cardDismiss(card));
  await expect(dashboard.getByRole("alert").filter({ hasText: "Could not read every worktree, so none was dismissed." })).toBeVisible();
  await expect(card).toContainText(`Showing ${WORKTREE_CLEANUP_ISSUE_LIMIT} of ${total}.`);
  await dismissFrom(cardDismiss(card));
  await expect(card).toHaveCount(0);
  expect((await dashboard.request.post(daemon.baseURL + "/api/worktrees/inbox-cleanup/recheck", { data: {} })).ok()).toBe(true);
  await dashboard.reload();
  await expect(inboxMark(dashboard, 0)).toBeVisible();
});

test("the compact card fits a narrow Inbox and its Dismiss menu works from the keyboard", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes", "beta-notes"]);
  await dashboard.setViewportSize({ width: 440, height: 850 });
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await card.getByRole("button", { name: /^Select all/ }).click();
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  for (const name of [/^Clear selection/, /^Delete all/, /^Delete these/, /^Dismiss Worktree cleanup/, /^Check selected/, /^Dismiss selected/, /^Delete selected/]) {
    const button = card.getByRole("button", { name });
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  // Stacked under the name, what is only here gets the row's width, not a column's share of it.
  const row = card.getByRole("row", { name: /alpha-notes/ });
  const [rowBox, costBox] = await Promise.all([row.boundingBox(), row.getByText(/only here/).boundingBox()]);
  expect(costBox!.width).toBeGreaterThan(rowBox!.width * 0.75);
  await cardDismiss(card).scrollIntoViewIfNeeded();
  await shoot(dashboard, "compact-narrow");

  await cardDismiss(card).focus();
  await dashboard.keyboard.press("Enter");
  const menu = dashboard.getByRole("menu", { name: "Hide this whole card for" });
  await expect(menu.getByRole("menuitem")).toHaveText([/^1 dayUntil tomorrow/, /^3 days/, /^1 week/, /^1 month/, /^Until something changes/]);
  await expect(menu.getByRole("menuitem", { name: "1 day" })).toBeFocused();
  await expect(menu).toBeInViewport({ ratio: 1 });
  // The menu opens above the dialog it belongs to, and Escape closes only the menu.
  expect(await menu.getByRole("menuitem").first().evaluate(el => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  })).toBe(true);
  await shoot(dashboard, "compact-menu-narrow");
  await dashboard.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "3 days" })).toBeFocused();
  await dashboard.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(cardDismiss(card)).toBeFocused();
  await expect(card).toBeVisible();
});

test("the card dismissed for a week stays away through new and changed worktrees, until it is shown again in Settings", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { root, recheck } = await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes", "beta-notes"]);
  const peer = await dashboard.context().newPage();
  await peer.goto(daemon.baseURL + "/#/fleet");
  await expect(inboxMark(peer, 1)).toBeVisible();
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await cardDismiss(card).click();
  await expect(dashboard.getByRole("menu", { name: "Hide this whole card for" })).toBeVisible();
  await shoot(dashboard, "dismiss-menu");
  await dashboard.keyboard.press("Escape");

  // A refusal stays on the card it did not hide.
  await dashboard.route("**/inbox-cleanup/snooze", route => route.fulfill({ status: 500, json: { error: "Database busy." } }), { times: 1 });
  await dismissFrom(cardDismiss(card), "1 week");
  await expect(card.getByRole("alert")).toContainText("Could not dismiss it: Database busy.");
  await dismissFrom(cardDismiss(card), "1 week");
  await expect(card).toHaveCount(0);
  await expect(inboxMark(peer, 0)).toBeVisible();
  await dashboard.getByRole("dialog", { name: "Attention inbox" }).getByRole("button", { name: "Close (esc)" }).click();

  // What used to bring it back at once: a change to a listed worktree, and a newly flagged one.
  writeFileSync(join(root, "alpha-notes", "more.txt"), "changed");
  mkdirSync(join(root, "another-folder"));
  writeFileSync(join(root, "another-folder", "draft.txt"), "new");
  settle(join(root, "another-folder"));
  expect((await dashboard.request.post(daemon.baseURL + "/api/worktrees/automatic-cleanup/run", { data: {} })).ok()).toBe(true);
  await recheck();
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  await dashboard.reload();
  const cases = dashboard.getByRole("region", { name: "Cleanup cases" });
  await expect(cases).toContainText("another-folder");
  await expect(inboxMark(dashboard, 0)).toBeVisible();
  await expect(inboxMark(peer, 0)).toBeVisible();
  await daemon.shutdown();
  await daemon.restart();
  await dashboard.reload();
  await expect(cases).toContainText(/Worktree cleanup is hidden from Inbox until [A-Z][a-z]{2} \d+, .+, including anything new\./);
  await expect(inboxMark(dashboard, 0)).toBeVisible();
  await cases.scrollIntoViewIfNeeded();
  await shoot(dashboard, "dismissed-in-settings");
  await cases.getByRole("button", { name: "Show Worktree cleanup in Inbox" }).click();
  await expect(cases).not.toContainText("hidden from Inbox until");
  await expect(inboxMark(dashboard, 1)).toBeVisible();
  await peer.reload();
  await inboxMark(peer, 1).click();
  await expect(peer.getByRole("region", { name: "Worktree cleanup" })).toContainText("another-folder");
  await peer.close();
});

test("selected worktrees dismissed for a period leave the rest listed and come back one by one from Settings", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { root, recheck } = await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes", "beta-notes", "gamma-notes"]);
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await inboxMark(dashboard, 1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const line = (id: string) => card.getByRole("button", { name: id, exact: true });
  for (const id of ["alpha-notes", "beta-notes"]) await card.getByRole("checkbox", { name: `Select ${id} for inspection or dismissal` }).check();
  await card.getByRole("button", { name: "Dismiss selected (2)" }).click();
  await expect(dashboard.getByRole("menu", { name: "Hide the 2 selected for" })).toBeVisible();
  await dashboard.getByRole("menuitem", { name: "3 days", exact: true }).click();
  await expect(line("alpha-notes")).toHaveCount(0);
  await expect(line("beta-notes")).toHaveCount(0);
  await expect(line("gamma-notes")).toBeVisible();
  writeFileSync(join(root, "alpha-notes", "more.txt"), "changed");
  await recheck();
  await expect(line("gamma-notes")).toBeVisible();
  await expect(line("alpha-notes")).toHaveCount(0);
  await dashboard.getByRole("dialog", { name: "Attention inbox" }).getByRole("button", { name: "Close (esc)" }).click();
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  const cases = dashboard.getByRole("region", { name: "Cleanup cases" });
  await expect(cases.getByText(/^Hidden from Inbox until/)).toHaveCount(2);
  const show = cases.getByRole("button", { name: "Show in Inbox", exact: true });
  await expect(show).toHaveCount(2);
  await show.first().click();
  await expect(show).toHaveCount(1);
  await inboxMark(dashboard, 1).click();
  await expect(card.getByRole("checkbox")).toHaveCount(3);
});

test("both timed dismissals work when worktree cleanup recovery is the only Inbox preview on", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  // The other two flags that load the Inbox's timed dismissals. Neither may be what makes this work.
  for (const id of ["inbox-title-bar", "workflow-inbox-cards"]) {
    expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", { data: { kind: "flag", id, enabled: false } })).ok()).toBe(true);
  }
  await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes", "beta-notes"], false);
  await expect(inboxMark(dashboard, 1)).toHaveCount(0);
  await dashboard.setViewportSize({ width: 1400, height: 960 });
  await inboxCount(dashboard).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  const line = (id: string) => card.getByRole("button", { name: id, exact: true });
  await card.getByRole("checkbox", { name: "Select alpha-notes for inspection or dismissal" }).check();
  await dismissFrom(card.getByRole("button", { name: "Dismiss selected (1)" }), "1 day");
  await expect(line("alpha-notes")).toHaveCount(0);
  await expect(line("beta-notes")).toBeVisible();
  await dismissFrom(cardDismiss(card), "1 week");
  await expect(card).toHaveCount(0);
  await dashboard.goto(daemon.baseURL + "/#/settings/worktrees");
  await dashboard.reload();
  const cases = dashboard.getByRole("region", { name: "Cleanup cases" });
  await expect(cases).toContainText(/Worktree cleanup is hidden from Inbox until .+, including anything new\./);
  await expect(cases.getByText(/^Hidden from Inbox until/)).toHaveCount(1);
  await expect(inboxCount(dashboard)).toHaveCount(0);
  await cases.scrollIntoViewIfNeeded();
  await shoot(dashboard, "recovery-only-dismissed");

  await cases.getByRole("button", { name: "Show Worktree cleanup in Inbox" }).click();
  await expect(inboxCount(dashboard)).toBeVisible();
  await cases.getByRole("button", { name: "Show in Inbox", exact: true }).click();
  await expect(cases.getByText(/^Hidden from Inbox until/)).toHaveCount(0);
  await inboxCount(dashboard).click();
  await expect(line("alpha-notes")).toBeVisible();
  await expect(line("beta-notes")).toBeVisible();
});

test.describe("a short dismissal period", () => {
  test.use({ daemonEnv: { MISSION_SNOOZE_SWEEP_MS: "250", MISSION_ATTENTION_SNOOZE_DELAY_MS: "4000" } });

  test("the card comes back by itself once its period ends", async ({ dashboard, daemon }) => {
    test.setTimeout(180_000);
    await seedFinishedCheckouts(dashboard, daemon, ["alpha-notes"]);
    await inboxMark(dashboard, 1).click();
    const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
    await dismissFrom(cardDismiss(card), "1 day");
    await expect(card).toHaveCount(0);
    await expect(card).toBeVisible({ timeout: 15_000 });
    expect(withDaemonDb(daemon, db => db.prepare("SELECT COUNT(*) AS n FROM attention_snoozes").get())).toEqual({ n: 0 });
  });

  test("dismissed worktrees come back to an open Inbox by themselves, even once they left the listed page", async ({ dashboard, daemon }) => {
    test.setTimeout(180_000);
    const total = WORKTREE_CLEANUP_ISSUE_LIMIT + 2;
    seedInterruptedMoves(daemon, Array.from({ length: total }, (_, i) => "held-folder-" + i));
    for (const id of ["inbox-title-bar", "worktree-cleanup-recovery"]) {
      expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
    }
    await dashboard.goto(daemon.baseURL + "/#/fleet");
    await dashboard.reload();
    await inboxMark(dashboard, 1).click();
    const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
    const partial = card.getByText(`Showing ${WORKTREE_CLEANUP_ISSUE_LIMIT} of ${total}.`);
    await expect(partial).toBeVisible();
    // From here on nothing reloads the page, and no page asks for another check or sweep.
    const asked: string[] = [];
    dashboard.on("request", request => {
      if (/inbox-cleanup\/recheck|automatic-cleanup\/run/.test(request.url())) asked.push(request.url());
    });
    let loads = 0;
    dashboard.on("load", () => { loads++; });
    await card.getByRole("button", { name: /^Select all/ }).click();
    await dismissFrom(card.getByRole("button", { name: `Dismiss selected (${WORKTREE_CLEANUP_ISSUE_LIMIT})` }), "1 day");
    await expect(card.getByRole("checkbox")).toHaveCount(2);
    await expect(partial).toHaveCount(0);
    await expect(partial).toBeVisible({ timeout: 15_000 });
    await expect(card.getByRole("checkbox")).toHaveCount(WORKTREE_CLEANUP_ISSUE_LIMIT);
    expect(withDaemonDb(daemon, db => db.prepare("SELECT COUNT(*) AS n FROM attention_snoozes").get())).toEqual({ n: 0 });
    expect({ asked, loads }).toEqual({ asked: [], loads: 0 });
  });
});
