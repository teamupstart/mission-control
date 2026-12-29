import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeActionPreview, WorktreeInventory } from "../../src/shared/worktrees.ts";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

// This spec covers the single-scroll Worktrees layout (when `worktrees-split-view` is off);
// the default-on tabbed layout is covered by `worktrees-split-view.spec.ts`.
test.beforeEach(async ({ daemon }) => {
  await setFeatureFlag(daemon.baseURL, "worktrees-split-view", false);
});

const EVIDENCE = artifactsDir("settings-worktrees");

/**
 * How long an executed cleanup may take to finish in the background.
 *
 * Execute itself answers once the preview is claimed, so the dialog closes at once. The work
 * behind it is real git - a return is a fetch, then a reset of a checkout on disk to the
 * fetched remote default - so this window is about the disk, not about the dialog. Measured
 * at six to eight seconds on a developer's machine.
 */
const EXECUTES_MS = 30_000;

async function shoot(page: Page, name: string, fullPage = false): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, fullPage, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/settings-worktrees/${name}.png`);
}

test("Cmd+Enter executes safe prune and refuses a blocked worktree preview", async ({ dashboard, daemon }) => {
  const executions: unknown[] = [];
  dashboard.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/worktrees/actions/execute") {
      executions.push(request.postDataJSON());
    }
  });
  const acquire = async () => {
    const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label: "pipeline scratch regression" },
    });
    expect(response.status()).toBe(201);
    return await response.json() as { path: string; leaseId: string };
  };
  const scratch = await acquire();
  const work = await acquire();
  for (const target of [scratch, work]) {
    const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
      data: { leaseId: target.leaseId },
    });
    expect(returned.ok()).toBe(true);
    mkdirSync(join(target.path, ".pipeline"));
    writeFileSync(join(target.path, ".pipeline/.memory-count-at-start"), "0\n");
  }
  const savedOutput = join(work.path, "cache/local.txt");
  mkdirSync(join(work.path, "cache"));
  writeFileSync(savedOutput, "saved build output\n");
  const config = await dashboard.request.put(`${daemon.baseURL}/api/worktrees/config`, {
    data: { repositories: { [join(daemon.repo, ".git")]: { preservePaths: ["cache/local.txt"] } } },
  });
  expect(config.ok()).toBe(true);

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const response = dashboard.waitForResponse((result) => result.url().endsWith("/api/worktrees/actions/preview"));
  await pool.getByRole("button", { name: "Preview safe prune" }).click();
  const result = await (await response).json() as WorktreeActionPreview;
  expect(result.affected.map((item) => item.path)).toEqual([scratch.path]);
  expect(result.requiredAcknowledgements).toEqual([]);
  const preview = dashboard.getByRole("dialog", { name: "prune worktree preview" });
  await expect(preview.getByRole("button", { name: "Execute" })).toBeEnabled();
  await expectContentClearsBorder(preview);
  await shoot(dashboard, "12-scratch-safe-prune-preview");
  await preview.getByRole("button", { name: "Cancel" }).focus();
  await dashboard.keyboard.press("Meta+Enter");
  await expect(preview).toHaveCount(0);
  await expect(pool.locator(".wt-slot", { hasText: scratch.path })).toHaveCount(0, { timeout: EXECUTES_MS });
  await expect(pool.locator(".wt-slot", { hasText: work.path })).toBeVisible();
  expect(existsSync(scratch.path)).toBe(false);
  expect(readFileSync(savedOutput, "utf8")).toBe("saved build output\n");
  expect(executions).toHaveLength(1);
  await shoot(dashboard, "13-scratch-pruned-real-work-preserved");

  // Saved ordinary paths still require an explicit acknowledgement before deleting a slot.
  await pool.getByRole("button", { name: "Preview safe prune" }).click();
  await expect(preview.getByText("No clean, merged, process-free, unreferenced slots are safe to prune.")).toBeVisible();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeDisabled();
  await expectContentClearsBorder(preview);
  await preview.getByRole("button", { name: "Cancel" }).focus();
  await dashboard.keyboard.press("Meta+Enter");
  await expect(preview).toBeVisible();
  expect(executions).toHaveLength(1);
  expect(readFileSync(savedOutput, "utf8")).toBe("saved build output\n");
  await shoot(dashboard, "14-real-work-blocks-safe-prune");
});

for (const action of ["destroy", "prune"] as const) {
  test(`${action} executes an idle slot after sibling process churn without refreshing`, async ({ dashboard, daemon }) => {
    const acquire = async (label: string) => {
      const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
        data: { repositoryPath: daemon.repo, label },
      });
      expect(response.status()).toBe(201);
      return await response.json() as { path: string; leaseId: string };
    };
    const target = await acquire("idle cleanup target");
    const sibling = await acquire("busy sibling");
    const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
      data: { leaseId: target.leaseId },
    });
    expect(returned.ok()).toBe(true);
    const inventory = async () => await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json() as WorktreeInventory;
    const occupants: ReturnType<typeof spawn>[] = [];
    const addOccupant = async () => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        cwd: sibling.path, stdio: "ignore",
      });
      occupants.push(child);
      await once(child, "spawn");
      await expect.poll(async () => (await inventory()).repositories.flatMap((pool) => pool.slots)
        .find((slot) => slot.path === sibling.path)?.processes.count).toBe(occupants.length);
    };
    try {
      await addOccupant();
      await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
      const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
      const disclosure = pool.getByRole("button", { name: /demo-repo/ });
      if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
      const previewResponse = dashboard.waitForResponse((response) => response.url().endsWith("/api/worktrees/actions/preview"));
      if (action === "destroy") {
        await pool.locator(".wt-slot", { hasText: target.path }).getByRole("button", { name: /^Destroy$/ }).click();
      } else {
        await pool.getByRole("button", { name: "Preview safe prune" }).click();
      }
      const original = await (await previewResponse).json() as WorktreeActionPreview;
      expect(original.affected.map((item) => item.path)).toEqual([target.path]);
      const preview = dashboard.getByRole("dialog", { name: `${action} worktree preview` });
      await expect(preview.getByRole("button", { name: "Execute" })).toBeEnabled();
      await expectContentClearsBorder(preview);

      // Force a real occupancy change AFTER the token is minted. Holding both processes
      // alive makes this deterministic, without racing a short-lived child against Git.
      await addOccupant();
      expect((await inventory()).revision).not.toBe(original.inventoryRevision);
      await shoot(dashboard, `10-${action}-sibling-churn-preview`);
      const executed = dashboard.waitForResponse((response) => response.url().endsWith("/api/worktrees/actions/execute"));
      await preview.getByRole("button", { name: "Execute" }).click();
      expect((await executed).status()).toBe(202);
      await expect(preview).toHaveCount(0);
      await expect(pool.locator(".wt-slot", { hasText: target.path })).toHaveCount(0, { timeout: EXECUTES_MS });
      await expect(pool.locator(".wt-slot", { hasText: sibling.path })).toBeVisible();
      expect(existsSync(target.path)).toBe(false);
      expect(existsSync(sibling.path)).toBe(true);
      const remaining = (await inventory()).repositories.flatMap((entry) => entry.slots);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]).toMatchObject({ path: sibling.path, state: "leased", processes: { count: 2 } });
      await shoot(dashboard, `11-${action}-sibling-churn-complete`);
    } finally {
      await Promise.all(occupants.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }));
    }
  });
}

test("Settings Worktrees configures, inventories, previews, blocks, launches, and stays bounded", async ({
  dashboard,
  daemon,
  context,
}) => {
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "settings evidence" },
  });
  expect(acquired.status()).toBe(201);
  const lease = await acquired.json() as { path: string; leaseId: string };

  // Search is one route into the same registered category. The result lands on the native
  // inventory anchor, while the direct hash below proves the bookmark grammar too.
  await dashboard.keyboard.press("Meta+k");
  await dashboard.getByRole("combobox", { name: "Search everything" }).fill("native worktree pools");
  await dashboard.getByRole("option", { name: /Repository worktrees/ }).click();
  await expect(dashboard).toHaveURL(/#\/settings\/worktrees$/);
  await expect(dashboard.getByRole("tab", { name: /Worktrees/ })).toHaveAttribute("aria-selected", "true");
  await expect(dashboard.getByText(/Mission Control owns these checkouts/)).toBeVisible();

  const repo = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  await expect(repo).toBeVisible();
  await repo.getByRole("button", { name: /demo-repo/ }).click();
  await expect(repo.getByText(lease.path)).toBeVisible();
  await expect(repo.getByText("leased", { exact: true })).toBeVisible();

  // Capacity edits are future-only. The saved one-slot maximum leaves this live lease in
  // place, and a second open dashboard converges through the content-free SSE invalidation.
  const second = await context.newPage();
  await second.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const secondMax = second.getByLabel("Default maximum native slots");

  // This page can only converge through an invalidation it is SUBSCRIBED to, and `goto`
  // resolves long before the stream is up. Editing in the gap sends the one event this
  // page needed while nothing is listening, after which it sits on the value it first
  // fetched and the assertion below waits out its timeout - a race in the fixture, not a
  // regression, and the one that made this spec fail under a loaded machine.
  //
  // Two readiness facts, because they are different claims and only both together close
  // the gap: the value proves this page's own fetch has LANDED (so a pass cannot be it
  // simply never having shown the old number), and the connection segment proves the
  // stream is UP - it is the app's own published state, and it names "reconnecting" for
  // exactly the window in which an invalidation would be dropped.
  const before = (await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json()) as {
    config: { maxSlots: number };
  };
  await expect(secondMax).toHaveValue(String(before.config.maxSlots));
  await expect(
    second.getByRole("button", { name: /^Keep awake - (?!Mission Control is reconnecting)/ }),
  ).toBeVisible();

  const defaultMax = dashboard.getByLabel("Default maximum native slots");
  await defaultMax.fill("4");
  await expect.poll(async () => (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json())
    .toMatchObject({ config: { maxSlots: 4 } });
  await expect(secondMax).toHaveValue("4");
  await second.close();

  // The capacity bar is the pane's answer to "do I have room". Its track width is the
  // configured maximum, so raising it to four leaves this one live lease holding a quarter
  // of the track - and every count on it is restated as text beside it, never by fill alone.
  const bar = repo.getByRole("img");
  await expect(bar).toHaveAttribute("aria-label", "1 leased, 0 available, 0 quarantined, 3 more may be created, maximum 4");
  // All four lifecycle counts are readable as text, zeroes included: the track has no
  // width to draw "0 quarantined" with, and that is exactly why the legend has to say it.
  for (const words of ["1 leased", "0 available", "0 quarantined", "3 more may be created"]) {
    await expect(repo.getByText(words, { exact: true })).toBeVisible();
  }
  await expect(repo.getByText("1 of 4 slots", { exact: true })).toBeVisible();
  await dashboard.getByText(/Mission Control owns these checkouts/).scrollIntoViewIfNeeded();
  await shoot(dashboard, "00-pools-populated");

  // Clipboard feedback and terminal opening both use their established abstractions. The
  // daemon's fake cmux records the latter, so no real external window opens in this suite.
  await repo.getByRole("button", { name: "Copy path" }).click();
  await expect(repo.getByRole("button", { name: "Copied" })).toBeVisible();
  await repo.getByLabel("Terminal backend for slot 1").selectOption("cmux");
  await repo.getByRole("button", { name: "Open terminal" }).click();
  await expect.poll(() => readdirSync(daemon.recordDir).filter((name) => name.startsWith("cmux-")).length).toBe(1);

  // A clean manual lease has an actionable preview, with focus inside the dialog and the
  // fixed server-resolved path visible before execution.
  await repo.getByRole("button", { name: "Return", exact: true }).click();
  const preview = dashboard.getByRole("dialog", { name: "return worktree preview" });
  await expect(preview).toBeVisible();
  await expect(preview.getByText(lease.path)).toBeVisible();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeEnabled();
  await expect(preview.locator(":focus")).toBeVisible();
  // Its Execute/Cancel footer used to carry `.modal-actions`, a class with no CSS rule, so
  // both buttons rendered flush against the panel border.
  await expectContentClearsBorder(preview);
  await shoot(dashboard, "02-actionable-return-preview");
  const staleFile = join(lease.path, "appeared-after-preview.txt");
  writeFileSync(staleFile, "state changed\n");
  // Execute is accepted at once and rechecked in the background. The recheck sees the new
  // file, refuses, and reports it above the pools with the remedy a person needs.
  await preview.getByRole("button", { name: "Execute" }).click();
  await expect(preview).toHaveCount(0);
  const background = dashboard.getByRole("region", { name: "Background cleanup" });
  await expect(background.getByText("State changed after this preview.")).toBeVisible({ timeout: EXECUTES_MS });
  await shoot(dashboard, "15-stale-preview-reported-in-background");
  await background.getByRole("button", { name: "Preview again" }).click();
  await expect(preview.getByText(/Dirty or untracked work will be discarded/)).toBeVisible();
  // The report survives the retry until that retry is executed: cancelling it loses nothing.
  await expect(background.getByText("State changed after this preview.")).toBeVisible();
  await preview.getByRole("button", { name: "Cancel" }).click();
  await expect(background.getByText("State changed after this preview.")).toBeVisible();

  // A dismissal the daemon refuses leaves the report where it was and says so.
  await dashboard.route("**/api/worktrees/operations/*/dismiss", (route) => route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ error: "worktree operations unavailable" }),
  }));
  // With no confirmed removal the tooltip stays neutral: an owner may already have been recovered.
  await expect(background.getByRole("button", { name: "Dismiss" }))
    .toHaveAccessibleDescription("Hide this report; dismissing it does not undo or retry anything");
  await background.getByRole("button", { name: "Dismiss" }).click();
  await expect(dashboard.getByText("That cleanup report could not be dismissed: worktree operations unavailable")).toBeVisible();
  await expect(background.getByText("State changed after this preview.")).toBeVisible();
  await dashboard.unroute("**/api/worktrees/operations/*/dismiss");
  await background.getByRole("button", { name: "Dismiss" }).click();
  await expect(background).toHaveCount(0);
  unlinkSync(staleFile);

  // A process whose cwd is the leased path is an unacknowledgeable blocker. The preview
  // may name the count, never its command line, and Execute remains unavailable.
  const occupant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: lease.path,
    stdio: "ignore",
  });
  try {
    await dashboard.waitForTimeout(200);
    await repo.getByRole("button", { name: "Return", exact: true }).click();
    const blocked = dashboard.getByRole("dialog", { name: "return worktree preview" });
    await expect(blocked.getByText("Cannot execute")).toBeVisible();
    await expect(blocked.getByText(/Known processes must exit/)).toBeVisible();
    await expect(blocked.getByRole("button", { name: "Execute" })).toBeDisabled();
    await shoot(dashboard, "03-process-blocker");
    await blocked.getByRole("button", { name: "Cancel" }).click();
  } finally {
    occupant.kill("SIGKILL");
  }

  // The tunable settings lead the pane, above the pool ledger, so a person does not scroll
  // past every pool to reach them. The Treehouse section is gone entirely.
  const heading = (name: string) => dashboard.getByRole("heading", { name, exact: true });
  const top = async (name: string) => (await heading(name).boundingBox())!.y;
  await expect(heading("Defaults")).toBeVisible();
  expect(await top("Defaults")).toBeLessThan(await top("Task worktree retention"));
  expect(await top("Task worktree retention")).toBeLessThan(await top("Pools"));
  await expect(dashboard.getByRole("checkbox", { name: "Use native worktrees by default" })).toBeVisible();
  await expect(dashboard.getByRole("spinbutton", { name: "Default maximum native slots" })).toBeVisible();
  await expect(dashboard.getByText(/Treehouse/)).toHaveCount(0);
  await heading("Defaults").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await shoot(dashboard, "01-desktop-settings-first-inventory");

  // The page itself never overflows sideways. Slot detail owns the bounded horizontal
  // scroll at a narrow viewport, and every policy card stacks within the pane.
  await dashboard.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => dashboard.evaluate(() => ({
    client: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth,
  }))).toEqual({ client: 390, scroll: 390 });
  await expect(repo).toBeVisible();
  await shoot(dashboard, "04-narrow-inventory", true);
});

test("refreshing a preview drops acknowledgements that the new token does not require", async ({
  dashboard,
  daemon,
}) => {
  // Two previews and a real return, and a return is `git fetch` plus a reset to the fetched
  // remote default on a checkout on disk. That is seconds of git per Execute, so the default
  // thirty is a budget for the browser and not for the work underneath it.
  test.setTimeout(120_000);
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "acknowledgement refresh" },
  });
  expect(acquired.status()).toBe(201);
  const lease = await acquired.json() as { path: string };
  const dirtyFile = join(lease.path, "dirty-before-preview.txt");
  writeFileSync(dirtyFile, "preview this risk\n");

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const repo = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  await repo.getByRole("button", { name: /demo-repo/ }).click();
  await repo.getByRole("button", { name: "Return", exact: true }).click();
  const preview = dashboard.getByRole("dialog", { name: "return worktree preview" });
  const dirtyAcknowledgement = preview.getByRole("checkbox", {
    name: /Dirty or untracked work will be discarded/,
  });
  await dirtyAcknowledgement.check();

  unlinkSync(dirtyFile);
  await preview.getByRole("button", { name: "Execute" }).click();
  await expect(preview).toHaveCount(0);
  const background = dashboard.getByRole("region", { name: "Background cleanup" });
  const stale = background.getByText("State changed after this preview.");
  await expect(stale).toBeVisible({ timeout: EXECUTES_MS });
  await background.getByRole("button", { name: "Preview again" }).click();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeEnabled();
  await expect(dirtyAcknowledgement).toHaveCount(0);
  // Revalidation is deliberately conservative. Under full-suite host contention, one of
  // the bounded Git reads can temporarily degrade and produce another honest "changed" even
  // when the checkout did not materially change. Follow the exact recovery offered to a
  // person, while keeping the retry bound low so persistent instability still fails this.
  const slot = repo.locator(".wt-slot", { hasText: lease.path });
  const returned = slot.getByText("available", { exact: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await preview.getByRole("button", { name: "Execute" }).click();
    await expect(preview).toHaveCount(0);
    await expect.poll(async () => {
      if (await returned.isVisible()) return "returned";
      return await stale.isVisible() ? "changed" : "waiting";
    }, { timeout: EXECUTES_MS }).not.toBe("waiting");
    if (await returned.isVisible()) break;
    await background.getByRole("button", { name: "Preview again" }).click();
    await expect(dirtyAcknowledgement).toHaveCount(0);
    await expect(preview.getByRole("button", { name: "Execute" })).toBeEnabled();
  }
  await expect(returned).toBeVisible();
});

test("Return settles an interrupted legacy lease after restart without replaying its cleanup list", async ({ dashboard, daemon }) => {
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "interrupted legacy return" },
  });
  expect(acquired.status()).toBe(201);
  const lease = await acquired.json() as { path: string; leaseId: string };
  const local = join(lease.path, "unfinished.txt");
  const ignored = join(lease.path, "ignored-output.txt");
  const scratch = join(lease.path, ".pipeline/DONE");
  writeFileSync(local, "save me\n");
  appendFileSync(join(daemon.repo, ".git/info/exclude"), "\n/ignored-output.txt\n");
  writeFileSync(ignored, "save this too\n");
  mkdirSync(join(lease.path, ".pipeline"));
  writeFileSync(scratch, "scratch survives\n");
  const oldCleanup = JSON.stringify(["README.md", "unfinished.txt"]);
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    const changed = db.prepare(`UPDATE worktree_slots SET state = 'returning', version = version + 1,
      requested_head_sha = current_head_sha, return_cleanup_ignored = ? WHERE active_lease_id = ?`)
      .run(oldCleanup, lease.leaseId);
    expect(Number(changed.changes)).toBe(1);
  });
  await daemon.restart();

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const repo = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = repo.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const slot = repo.locator(".wt-slot", { hasText: lease.path });
  const returnButton = slot.getByRole("button", { name: "Return", exact: true });
  await returnButton.click();
  const preview = dashboard.getByRole("dialog", { name: "return worktree preview" });
  await expectContentClearsBorder(preview);
  await expect(preview.getByText(/Save local work outside the slot first/)).toBeVisible();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeDisabled();
  expect(readFileSync(local, "utf8")).toBe("save me\n");
  withDaemonDb(daemon, (db) => {
    expect(db.prepare(`SELECT state, active_lease_id, return_cleanup_ignored FROM worktree_slots WHERE path = ?`)
      .get(lease.path)).toMatchObject({ state: "returning", active_lease_id: lease.leaseId, return_cleanup_ignored: oldCleanup });
  });
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();

  const saved = join(daemon.repo, "saved-from-legacy-slot");
  copyFileSync(local, saved);
  unlinkSync(local);
  await returnButton.click();
  await expect(preview.getByText("Save ignored files outside the slot before finishing this interrupted return.")).toBeVisible();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeDisabled();
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();
  const savedIgnored = join(daemon.repo, "saved-ignored-from-legacy-slot");
  copyFileSync(ignored, savedIgnored);
  unlinkSync(ignored);

  // Both HEAD states refer to the same commit. Only the detached one can be returned.
  execFileSync("git", ["-C", lease.path, "switch", "-qc", "legacy-return-fixture"]);
  await returnButton.click();
  await expect(preview.getByText("The checkout must be detached at the recorded return commit.")).toBeVisible();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeDisabled();
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();
  execFileSync("git", ["-C", lease.path, "switch", "-q", "--detach"]);
  const tracked = join(lease.path, "README.md");
  const original = readFileSync(tracked, "utf8");
  await returnButton.click();
  await expect(preview.getByText(/without resetting or deleting files/)).toBeVisible();
  await expect(preview.getByText(/Resets .* to the fetched remote default/)).toHaveCount(0);
  await shoot(dashboard, "legacy-return-no-reset-preview");
  await preview.getByRole("button", { name: "Execute" }).click();
  await expect(slot.getByText("available", { exact: true })).toBeVisible({ timeout: EXECUTES_MS });
  expect(readFileSync(tracked, "utf8")).toBe(original);
  expect(readFileSync(saved, "utf8")).toBe("save me\n");
  expect(readFileSync(savedIgnored, "utf8")).toBe("save this too\n");
  expect(readFileSync(scratch, "utf8")).toBe("scratch survives\n");
  withDaemonDb(daemon, (db) => {
    expect(db.prepare(`SELECT state, active_lease_id, last_released_lease_id, return_cleanup_ignored FROM worktree_slots WHERE path = ?`)
      .get(lease.path)).toMatchObject({
      state: "available", active_lease_id: null, last_released_lease_id: lease.leaseId, return_cleanup_ignored: null,
    });
  });
});

test("Destroy reclaims an exactly owned lease that a transient observation quarantined", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(120_000);
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "quarantined destroy" },
  });
  expect(acquired.status()).toBe(201);
  const lease = await acquired.json() as { path: string; leaseId: string };

  // This is the state from the field failure: an exact active lease remains in the row,
  // but a transient process observation moved the slot to quarantine. The Settings panel
  // deliberately offers Destroy for that state, so Execute must be able to finish it.
  withDaemonDb(daemon, (db) => {
    const changed = db.prepare(
      `UPDATE worktree_slots
          SET state = 'quarantined', version = version + 1,
              quarantine_reason = 'slot process occupancy is unknown',
              quarantine_category = 'observation', quarantined_at = ?,
              last_error = 'cwd listing failed: exit 1'
        WHERE active_lease_id = ? AND state = 'leased'`,
    ).run(Date.now(), lease.leaseId);
    expect(Number(changed.changes)).toBe(1);
  });

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const repo = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = repo.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const slot = repo.locator(".wt-slot", { hasText: lease.path });
  await expect(slot.getByText("quarantined", { exact: true })).toBeVisible();
  // A recoverable category, but the slot still holds its lease, which recovery never releases:
  // Settings must not promise that Reconcile will bring it back.
  await expect(slot.getByText("Needs operator action", { exact: true })).toBeVisible();
  await expect(slot.getByText("Reconcile returns it once re-proven", { exact: true })).toHaveCount(0);
  await expect(slot.getByText("size unknown", { exact: true })).toBeVisible();
  await slot.getByRole("button", { name: "Destroy", exact: true }).click();

  const preview = dashboard.getByRole("dialog", { name: "destroy worktree preview" });
  await expect(preview.getByText(lease.path)).toBeVisible();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeEnabled();
  await shoot(dashboard, "08-quarantined-destroy-preview");
  await preview.getByRole("button", { name: "Execute" }).click();

  await expect(preview).toHaveCount(0);
  await expect.poll(() => existsSync(lease.path), { timeout: EXECUTES_MS }).toBe(false);
  await expect(repo.getByText("0 of 16 slots", { exact: true })).toBeVisible({ timeout: EXECUTES_MS });
  await shoot(dashboard, "09-quarantined-destroy-complete");
});

test("Destroy empties a slot Git no longer recognizes after the main checkout was re-cloned", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(120_000);
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "orphaned destroy" },
  });
  expect(acquired.status()).toBe(201);
  const lease = await acquired.json() as { path: string; leaseId: string };

  // The field failure from 2026-11-17: a failed pool-wide Git read quarantined the slot while
  // it still held its lease, then the main checkout was moved aside and re-cloned, so the
  // slot's `.git` link names an administrative directory the repository no longer has.
  withDaemonDb(daemon, (db) => {
    const changed = db.prepare(
      `UPDATE worktree_slots
          SET state = 'quarantined', version = version + 1,
              quarantine_reason = 'Git worktree registrations are unknown: git worktree list failed',
              quarantine_category = 'observation', quarantined_at = ?
        WHERE active_lease_id = ? AND state = 'leased'`,
    ).run(Date.now(), lease.leaseId);
    expect(Number(changed.changes)).toBe(1);
  });
  const admin = readFileSync(join(lease.path, ".git"), "utf8").trim().replace(/^gitdir: /, "");
  rmSync(admin, { recursive: true, force: true });
  mkdirSync(join(lease.path, "docs/reports"), { recursive: true });
  writeFileSync(join(lease.path, "docs/reports/never-committed.md"), "uncommitted report\n");

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const repo = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = repo.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const slot = repo.locator(".wt-slot", { hasText: lease.path });
  await expect(slot.getByText("not a Git worktree", { exact: true })).toBeVisible();
  await expect(slot.getByText(/Git no longer recognizes this slot/)).toBeVisible();
  await expect(slot.getByText("Needs operator action", { exact: true })).toBeVisible();
  // Recovery re-proves a slot through Git, which this one can never pass, so it is not offered.
  await expect(slot.getByRole("button", { name: "Recover", exact: true })).toHaveCount(0);
  // Its manual lease is still live, so its owner can also let go while the files are kept.
  await expect(slot.getByRole("button", { name: "Return", exact: true })).toBeVisible();
  await slot.scrollIntoViewIfNeeded();
  await shoot(dashboard, "09-orphaned-slot-card");
  await slot.getByRole("button", { name: "Destroy", exact: true }).click();

  const preview = dashboard.getByRole("dialog", { name: "destroy worktree preview" });
  await expect(preview.getByText(lease.path)).toBeVisible();
  await expect(preview.getByText(/deleted from disk directly, because Git no longer recognizes it/)).toBeVisible();
  const acknowledgement = preview.getByRole("checkbox", { name: /Git no longer recognizes a target slot/ });
  await expect(acknowledgement).toBeVisible();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeDisabled();
  await acknowledgement.check();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeEnabled();
  await shoot(dashboard, "09a-orphaned-destroy-preview");
  await preview.getByRole("button", { name: "Execute" }).click();

  await expect(preview).toHaveCount(0);
  await expect.poll(() => existsSync(lease.path), { timeout: EXECUTES_MS }).toBe(false);
  await expect(repo.getByText("0 of 16 slots", { exact: true })).toBeVisible({ timeout: EXECUTES_MS });
  await shoot(dashboard, "09b-orphaned-destroy-complete");
});

/**
 * The field failure from 2026-11-26: Destroy on an orphaned slot with dependencies installed
 * failed three times on `ENOTEMPTY ... Electron.app/Contents/Resources`, because `fs.rm` under
 * Electron could not delete `default_app.asar`, and the slot stayed quarantined. This daemon runs
 * on plain Node, so the asar layer itself is proven in `test/remove-tree-electron.test.ts`; here
 * the operator's path is: the slot holding Electron's own tree is destroyed from the panel, its
 * row goes, and the pool's capacity comes back.
 */
test("Destroy removes an orphaned slot that holds Electron's node_modules tree and frees its capacity", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(120_000);
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "electron dependencies destroy" },
  });
  expect(acquired.status()).toBe(201);
  const lease = await acquired.json() as { path: string; leaseId: string };
  withDaemonDb(daemon, (db) => {
    const changed = db.prepare(
      `UPDATE worktree_slots
          SET state = 'quarantined', version = version + 1,
              quarantine_reason = 'Git worktree registrations are unknown: git worktree list failed',
              quarantine_category = 'observation', quarantined_at = ?
        WHERE active_lease_id = ? AND state = 'leased'`,
    ).run(Date.now(), lease.leaseId);
    expect(Number(changed.changes)).toBe(1);
  });
  // Installed dependencies: Electron's app bundle, with the real archive this checkout ships
  // when it is there (macOS) and a stand-in at the same path otherwise.
  const resources = join(lease.path, "node_modules/electron/dist/Electron.app/Contents/Resources");
  mkdirSync(resources, { recursive: true });
  const shipped = join(process.cwd(), "node_modules/electron/dist/Electron.app/Contents/Resources/default_app.asar");
  if (existsSync(shipped)) copyFileSync(shipped, join(resources, "default_app.asar"));
  else writeFileSync(join(resources, "default_app.asar"), "asar stand-in\n");
  writeFileSync(join(lease.path, "node_modules/electron/package.json"), "{\"name\":\"electron\"}\n");
  const admin = readFileSync(join(lease.path, ".git"), "utf8").trim().replace(/^gitdir: /, "");
  rmSync(admin, { recursive: true, force: true });

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const repo = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = repo.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  await expect(repo.getByText("1 of 16 slots", { exact: true })).toBeVisible();
  const slot = repo.locator(".wt-slot", { hasText: lease.path });
  await expect(slot.getByText("not a Git worktree", { exact: true })).toBeVisible();
  await repo.scrollIntoViewIfNeeded();
  await shoot(dashboard, "09c-electron-dependencies-orphaned-slot");
  await slot.getByRole("button", { name: "Destroy", exact: true }).click();

  const preview = dashboard.getByRole("dialog", { name: "destroy worktree preview" });
  await expect(preview.getByText(lease.path)).toBeVisible();
  await preview.getByRole("checkbox", { name: /Git no longer recognizes a target slot/ }).check();
  await preview.getByRole("button", { name: "Execute" }).click();

  await expect(preview).toHaveCount(0);
  await expect.poll(() => existsSync(lease.path), { timeout: EXECUTES_MS }).toBe(false);
  await expect(repo.getByText("0 of 16 slots", { exact: true })).toBeVisible({ timeout: EXECUTES_MS });
  await expect(repo.locator(".wt-slot", { hasText: lease.path })).toHaveCount(0);
  await expect(dashboard.getByText(/orphaned slot removal failed/)).toHaveCount(0);
  const inventory = await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json() as WorktreeInventory;
  expect(inventory.repositories.flatMap((pool) => pool.slots).some((entry) => entry.path === lease.path)).toBe(false);
  await repo.scrollIntoViewIfNeeded();
  await shoot(dashboard, "09d-electron-dependencies-destroy-complete");
});

/**
 * The three states the pane used to render as a heading over nothing, plus the one state
 * a number input cannot express.
 *
 * Loading, empty, and unavailable are three distinguishable conditions on the wire and
 * must look like three different things: an outage and an empty machine especially must
 * never read alike. Over capacity is driven from a routed inventory rather than the live
 * one because the only way to reach it for real is a maximum below the live slot count,
 * and the input's floor is one - which is the point, since lowering the maximum is allowed
 * to make the state visible and is never allowed to prune to fix it.
 *
 * The right-size preview at the end goes to the real daemon with the real pool id, so the
 * unchanged preview-first protocol is proved under the new presentation.
 */
test("Settings Worktrees gives loading, empty, unavailable, and over capacity real copy", async ({
  dashboard,
  daemon,
  context,
}) => {
  // A pool exists only once something has needed a checkout, which is the empty state's
  // whole point - so acquire one lease first and read the real inventory back.
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "capacity states" },
  });
  expect(acquired.status()).toBe(201);
  const current = await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json() as WorktreeInventory;
  const pool = current.repositories[0];
  expect(pool).toBeDefined();

  // Loading: the group has shape - skeleton rows and a sentence - before the fetch lands.
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const slowPage = await context.newPage();
  await slowPage.route("**/api/worktrees", async (route) => {
    await gate;
    await route.continue();
  });
  await slowPage.goto(`${daemon.baseURL}/#/settings/worktrees`);
  await expect(slowPage.getByRole("heading", { name: "Pools", exact: true })).toBeVisible();
  await expect(slowPage.getByText("Observing Git, process, and provider state…")).toBeVisible();
  await expect(slowPage.locator(".wt-skeleton")).toHaveCount(2);
  await shoot(slowPage, "06-pools-loading");
  release();
  await expect(slowPage.getByText("Observing Git, process, and provider state…")).toHaveCount(0);
  await slowPage.close();

  // Empty: an invitation to act, not a report of absence.
  const emptyPage = await context.newPage();
  await emptyPage.route("**/api/worktrees", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ ...current, repositories: [] } satisfies WorktreeInventory),
  }));
  await emptyPage.goto(`${daemon.baseURL}/#/settings/worktrees`);
  await expect(emptyPage.getByText("No pools yet.")).toBeVisible();
  await expect(emptyPage.getByText(/the first time something needs a checkout in a repository/)).toBeVisible();
  await shoot(emptyPage, "07-pools-empty");
  await emptyPage.close();

  // Unavailable: says the state could not be observed and offers Refresh. It must not
  // claim zero pools, which is what an operator would act on by creating one.
  const downPage = await context.newPage();
  await downPage.route("**/api/worktrees", (route) => route.fulfill({ status: 503, contentType: "application/json", body: "{}" }));
  await downPage.goto(`${daemon.baseURL}/#/settings/worktrees`);
  await expect(downPage.getByText("Pool capacity could not be observed.")).toBeVisible();
  await expect(downPage.getByText(/This is an outage, not an empty machine/)).toBeVisible();
  await expect(downPage.getByRole("button", { name: "Refresh" })).toBeEnabled();
  await expect(downPage.getByText("No pools yet.")).toHaveCount(0);
  await shoot(downPage, "09-pools-unavailable");
  await downPage.close();

  // Over capacity: labelled in words on the bar, in the legend, and in the row's sentence.
  const overPage = await context.newPage();
  await overPage.route("**/api/worktrees", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      ...current,
      repositories: [{
        ...pool!,
        status: "attention",
        policy: { ...pool!.policy, maxSlots: 16 },
        counts: { total: 18, leased: 17, available: 0, quarantined: 1, overCapacity: 2 },
      }],
    } satisfies WorktreeInventory),
  }));
  await overPage.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const overRow = overPage.locator(".wt-pool", { hasText: "demo-repo" });
  await expect(overRow.getByRole("img", { name: "17 leased, 0 available, 1 quarantined, 0 more may be created, 2 over the maximum, maximum 16" })).toBeVisible();
  for (const words of ["17 leased", "0 available", "1 quarantined", "0 more may be created", "2 over the maximum"]) {
    await expect(overRow.getByText(words, { exact: true })).toBeVisible();
  }
  await expect(overRow.getByText(/2 slots are over the maximum of 16\. Nothing was pruned to say so\./)).toBeVisible();
  await shoot(overPage, "08-pool-over-capacity");

  // The track is the configured maximum, so 17 leased against a ceiling of 16 saturates it
  // rather than rescaling it to the 18 slots that exist. The spill is the fixed-width cap
  // at the track's end plus the counts in words above - never a wider bar.
  await expect.poll(() => overRow.locator(".wt-bar-seg").evaluateAll(
    (nodes) => nodes.map((node) => (node as HTMLElement).style.width),
  )).toEqual(["100%"]);
  await expect(overRow.locator(".wt-bar-over")).toHaveCSS("width", "13px");

  // The row's own remedy is preview-first against the real pool, and cancelling changes
  // nothing - the same protocol the rest of this pane has always used.
  await overRow.getByRole("button", { name: "Preview right-size" }).click();
  const rightSize = overPage.getByRole("dialog", { name: "prune worktree preview" });
  await expect(rightSize).toBeVisible();
  await expect(rightSize.getByRole("heading", { name: /Prune worktree/ })).toBeVisible();
  await rightSize.getByRole("button", { name: "Cancel" }).click();
  await expect(rightSize).toHaveCount(0);
  await expect(overRow.getByRole("button", { name: "Preview right-size" })).toBeFocused();
  await overPage.close();
});

/**
 * A refresh that fails is not an outage, and must not be drawn as one.
 *
 * The panel greys every control on `!config` and falls the maximum-slots box back to a
 * hardcoded 16. So discarding a good inventory because ONE refresh failed does not merely
 * lose detail - it tells an operator whose maximum is 4 that their maximum is 16, in an
 * enabled-looking number field, with no marker saying the value is a placeholder. That is
 * the failure worth a spec: not "the panel went blank", but "the panel lied about a
 * setting". The real outage state - never having observed anything - still has to read as
 * an outage, which is the second half of this test.
 */
test("a failed refresh keeps the observed inventory instead of blanking it to a placeholder", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const maxSlots = dashboard.getByLabel("Default maximum native slots");
  await expect(maxSlots).toBeEnabled();
  await maxSlots.fill("4");
  await expect
    .poll(async () => (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json())
    .toMatchObject({ config: { maxSlots: 4 } });
  await expect(maxSlots).toHaveValue("4");

  // Exactly one refresh fails, the way a busy daemon drops one.
  let failures = 0;
  await dashboard.route("**/api/worktrees", async (route) => {
    if (route.request().method() === "GET" && failures === 0) {
      failures += 1;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  // "Refresh" is the button's own text; the long sentence beside it is a Tooltip, which
  // renders as `aria-describedby` and is deliberately NOT the accessible name.
  await dashboard.getByRole("button", { name: "Refresh", exact: true }).click();

  // The number the operator set is still the number on screen, and still editable. The
  // banner says the refresh failed - above data the panel still trusts, not instead of it.
  await expect(maxSlots).toHaveValue("4");
  await expect(maxSlots).toBeEnabled();
  await expect(dashboard.getByText("Worktree inventory is unavailable.")).toBeVisible();
  await expect(dashboard.getByText("Pool capacity could not be observed.")).toHaveCount(0);
});

/**
 * Bulk cleanup is one selection, one preview, one Execute, and no waiting on the dialog.
 *
 * Execute answers once the preview is claimed, so the dialog closing is not evidence the
 * work happened; the slots disappearing from the pool, and from disk, is. An unselected
 * sibling in the same pool proves the fixed set is exactly what was ticked.
 */
test("bulk destroy removes exactly the selected slots in the background", async ({ dashboard, daemon, context }) => {
  test.setTimeout(120_000);
  const leases: Array<{ path: string; leaseId: string }> = [];
  for (const label of ["bulk one", "bulk two", "bulk kept"]) {
    const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label },
    });
    expect(acquired.status()).toBe(201);
    leases.push(await acquired.json() as { path: string; leaseId: string });
  }
  for (const lease of leases) {
    const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
      data: { leaseId: lease.leaseId },
    });
    expect(returned.ok()).toBe(true);
  }
  const [first, second, kept] = leases;

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();

  const bulk = dashboard.getByRole("region", { name: "Bulk destroy selection" });
  await expect(bulk).toHaveCount(0);
  for (const lease of [first!, second!]) {
    await pool.locator(".wt-slot", { hasText: lease.path }).getByRole("checkbox", { name: /for bulk destroy/ }).check();
  }
  await expect(bulk.getByText("2 slots selected")).toBeVisible();

  // Select all adds the sibling, and deselecting it again leaves the two chosen slots.
  await pool.getByRole("button", { name: "Select all slots" }).click();
  await expect(bulk.getByText("3 slots selected")).toBeVisible();
  await pool.getByRole("button", { name: "Deselect all slots" }).click();
  await expect(bulk).toHaveCount(0);
  for (const lease of [first!, second!]) {
    await pool.locator(".wt-slot", { hasText: lease.path }).getByRole("checkbox", { name: /for bulk destroy/ }).check();
  }
  await shoot(dashboard, "16-bulk-selection");

  await bulk.getByRole("button", { name: "Destroy selected" }).click();
  const preview = dashboard.getByRole("dialog", { name: "destroy worktree preview" });
  await expect(preview.getByRole("heading", { name: "Destroy 2 selected worktrees" })).toBeVisible();
  await expect(preview.getByText(first!.path)).toBeVisible();
  await expect(preview.getByText(second!.path)).toBeVisible();
  await expect(preview.getByText(kept!.path)).toHaveCount(0);
  await expectContentClearsBorder(preview);
  await shoot(dashboard, "17-bulk-destroy-preview");

  // Hold this page's inventory refreshes for a moment so the accepted work is still on
  // screen when it is captured: the daemon removes two small fixture slots faster than a
  // screenshot. What renders meanwhile is the operation the real 202 returned.
  let releaseInventory = (): void => {};
  const inventoryHeld = new Promise<void>((resolve) => {
    releaseInventory = resolve;
  });
  await dashboard.route("**/api/worktrees", async (route) => {
    if (route.request().method() === "GET") await inventoryHeld;
    await route.continue();
  });
  const executed = dashboard.waitForResponse((response) => response.url().endsWith("/api/worktrees/actions/execute"));
  await preview.getByRole("button", { name: "Execute" }).click();
  expect((await executed).status()).toBe(202);
  await expect(preview).toHaveCount(0);
  await expect(bulk).toHaveCount(0);
  const background = dashboard.getByRole("region", { name: "Background cleanup" });
  await expect(background.getByText("2 worktrees")).toBeVisible();
  await expect(background.getByText(/^(queued|in progress)$/)).toBeVisible();
  for (const lease of [first!, second!]) {
    await expect(pool.locator(".wt-slot", { hasText: lease.path }).getByText(/^destroy (queued|in progress)$/)).toBeVisible();
  }
  await shoot(dashboard, "17b-bulk-destroy-queued-in-background");
  // Released, the route is a pass-through; removing it would orphan the held requests.
  releaseInventory();

  for (const lease of [first!, second!]) {
    await expect(pool.locator(".wt-slot", { hasText: lease.path })).toHaveCount(0, { timeout: EXECUTES_MS });
    expect(existsSync(lease.path)).toBe(false);
  }
  await expect(pool.locator(".wt-slot", { hasText: kept!.path })).toBeVisible();
  expect(existsSync(kept!.path)).toBe(true);
  await expect(dashboard.getByRole("region", { name: "Background cleanup" })).toHaveCount(0);
  await shoot(dashboard, "18-bulk-destroy-complete");

  // While a cleanup is still queued, its slot says so and offers nothing that could race it.
  // The daemon finishes too fast to catch that window reliably, so it is driven from a
  // routed inventory carrying one queued operation against the surviving slot.
  const current = await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json() as WorktreeInventory;
  const survivor = current.repositories.flatMap((repo) => repo.slots).find((slot) => slot.path === kept!.path)!;
  const pendingPage = await context.newPage();
  await pendingPage.route("**/api/worktrees", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      ...current,
      operations: [{
        id: "queued-destroy",
        request: { action: "destroy", target: { kind: "slot", slotId: survivor.id } },
        state: "queued",
        targets: [{ provider: "mission", id: survivor.id, path: survivor.path }],
        error: null,
        changed: false,
        removals: [{ id: survivor.id, path: survivor.path }],
        completed: [],
        queuedAt: Date.now(),
        finishedAt: null,
      }, {
        // Returning one task-owned slot also touches the task's other repositories.
        id: "queued-task-return",
        request: { action: "return", slotId: "task-owned-slot" },
        state: "queued",
        targets: [
          { provider: "git", id: "task-repo-1", path: "/work/task/secondary-repo" },
          { provider: "mission", id: "task-owned-slot", path: "/work/pool/task-owned" },
        ],
        error: null,
        changed: false,
        removals: [],
        completed: [],
        queuedAt: Date.now(),
        finishedAt: null,
      }],
    } satisfies WorktreeInventory),
  }));
  await pendingPage.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pendingPool = pendingPage.locator(".wt-pool", { hasText: "demo-repo" });
  const pendingDisclosure = pendingPool.getByRole("button", { name: /demo-repo/ });
  if (await pendingDisclosure.getAttribute("aria-expanded") !== "true") await pendingDisclosure.click();
  const pendingSlot = pendingPool.locator(".wt-slot", { hasText: survivor.path });
  await expect(pendingPage.getByRole("region", { name: "Background cleanup" }).getByText(survivor.path, { exact: true })).toBeVisible();
  await expect(pendingSlot.getByText("destroy queued", { exact: true })).toBeVisible();
  const taskReturn = pendingPage.getByRole("region", { name: "Background cleanup" });
  await expect(taskReturn.getByText("/work/pool/task-owned (+1 affected path)")).toBeVisible();
  await expect(taskReturn.getByText("2 worktrees")).toHaveCount(0);
  await expect(pendingSlot.getByRole("checkbox", { name: /for bulk destroy/ })).toBeDisabled();
  await expect(pendingSlot.getByRole("button", { name: "Destroy", exact: true })).toHaveCount(0);
  await shoot(pendingPage, "19-queued-cleanup-pending");
  await pendingPage.close();

  // A bulk destroy that stopped partway says which worktrees are already gone, and Preview
  // again asks only for what it left in place - never for a slot it removed.
  const partialPage = await context.newPage();
  await partialPage.route("**/api/worktrees", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      ...current,
      operations: [{
        id: "partial-destroy",
        request: { action: "destroy", target: { kind: "slots", slotIds: ["already-removed", survivor.id] } },
        state: "failed",
        targets: [
          { provider: "mission", id: "already-removed", path: first!.path },
          { provider: "mission", id: survivor.id, path: survivor.path },
        ],
        error: "git worktree remove failed",
        changed: false,
        removals: [
          { id: "already-removed", path: first!.path },
          { id: survivor.id, path: survivor.path },
        ],
        completed: [{ id: "already-removed", path: first!.path }],
        queuedAt: Date.now(),
        finishedAt: Date.now(),
      }],
    } satisfies WorktreeInventory),
  }));
  await partialPage.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const report = partialPage.getByRole("region", { name: "Background cleanup" });
  await expect(report.getByText("partly done", { exact: true })).toBeVisible();
  await expect(report.getByText("1 worktree was removed before this stopped; 1 left in place.")).toBeVisible();
  await expect(report.getByRole("list", { name: "Already removed" }).getByText(first!.path)).toBeVisible();
  await shoot(partialPage, "22-bulk-destroy-partly-done");
  const retried = partialPage.waitForRequest((request) => request.url().endsWith("/api/worktrees/actions/preview"));
  await report.getByRole("button", { name: "Preview again" }).click();
  expect(((await retried).postDataJSON() as { target: { slotIds: string[] } }).target.slotIds).toEqual([survivor.id]);
  const narrowed = partialPage.getByRole("dialog", { name: "destroy worktree preview" });
  await expect(narrowed.getByRole("heading", { name: "Destroy 1 selected worktree" })).toBeVisible();
  await expect(narrowed.getByText(survivor.path)).toBeVisible();
  await expect(narrowed.getByRole("button", { name: "Execute" })).toBeEnabled();
  await expectContentClearsBorder(narrowed);
  await narrowed.getByRole("button", { name: "Cancel" }).click();
  // Cancelling the retry keeps the report and its fixed remaining set; only Execute or Dismiss retires it.
  await expect(report.getByText("partly done", { exact: true })).toBeVisible();
  await expect(report.getByRole("button", { name: "Preview again" })).toBeVisible();
  await partialPage.close();
});

/**
 * A ticked slot that disappears before Destroy selected must not be quietly dropped.
 *
 * The regression: the selection used to be filtered against the current inventory, so a
 * vanished slot left it silently and the preview covered only the survivor - which an
 * operator could then execute without ever learning their set had changed. The selection is
 * now exactly what was ticked, the bar says how much of it is gone, and the server's
 * missing-slot blocker is what the preview shows.
 */
test("a bulk selection that lost a slot is blocked at preview, not silently narrowed", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  const leases: Array<{ path: string; leaseId: string }> = [];
  for (const label of ["narrowed survivor", "narrowed vanishes"]) {
    const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label },
    });
    expect(acquired.status()).toBe(201);
    leases.push(await acquired.json() as { path: string; leaseId: string });
  }
  for (const lease of leases) {
    const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
      data: { leaseId: lease.leaseId },
    });
    expect(returned.ok()).toBe(true);
  }
  const [survivor, vanishing] = leases;

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  for (const lease of leases) {
    await pool.locator(".wt-slot", { hasText: lease.path }).getByRole("checkbox", { name: /for bulk destroy/ }).check();
  }
  const bulk = dashboard.getByRole("region", { name: "Bulk destroy selection" });
  await expect(bulk.getByText("2 slots selected")).toBeVisible();

  // Another window destroys one of the ticked slots.
  const inventory = await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json() as WorktreeInventory;
  const target = inventory.repositories.flatMap((repo) => repo.slots).find((slot) => slot.path === vanishing!.path)!;
  const outside = await (await dashboard.request.post(`${daemon.baseURL}/api/worktrees/actions/preview`, {
    data: { action: "destroy", target: { kind: "slot", slotId: target.id } },
  })).json() as WorktreeActionPreview;
  const accepted = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/actions/execute`, {
    data: { token: outside.token, acknowledgements: [] },
  });
  expect(accepted.status()).toBe(202);
  await expect(pool.locator(".wt-slot", { hasText: vanishing!.path })).toHaveCount(0, { timeout: EXECUTES_MS });

  // The selection still counts both, and says one of them is gone.
  await expect(bulk.getByText("2 slots selected")).toBeVisible();
  await expect(bulk.getByText("1 no longer available")).toBeVisible();
  await shoot(dashboard, "20-bulk-selection-lost-a-slot");

  const previewed = dashboard.waitForRequest((request) => request.url().endsWith("/api/worktrees/actions/preview"));
  await bulk.getByRole("button", { name: "Destroy selected" }).click();
  const sent = (await previewed).postDataJSON() as { target: { slotIds: string[] } };
  expect(sent.target.slotIds).toHaveLength(2);
  expect(sent.target.slotIds).toContain(target.id);
  const preview = dashboard.getByRole("dialog", { name: "destroy worktree preview" });
  await expect(preview.getByRole("heading", { name: "Destroy 2 selected worktrees" })).toBeVisible();
  await expect(preview.getByText("Cannot execute")).toBeVisible();
  await expect(preview.getByText(/1 selected slot no longer exists/)).toBeVisible();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeDisabled();
  await expectContentClearsBorder(preview);
  await shoot(dashboard, "21-bulk-preview-blocked-by-vanished-slot");
  await preview.getByRole("button", { name: "Cancel" }).click();

  // Nothing was removed on the operator's behalf, and only they clear the selection.
  expect(existsSync(survivor!.path)).toBe(true);
  await expect(pool.locator(".wt-slot", { hasText: survivor!.path })).toBeVisible();
  await expect(bulk.getByText("2 slots selected")).toBeVisible();
  await bulk.getByRole("button", { name: "Clear selection" }).click();
  await expect(bulk).toHaveCount(0);
});

/**
 * The selection controls never build a request the server must refuse.
 *
 * The bulk request allows 128 slot ids. A selection may span pools, so the limit is enforced
 * where the selection is made: Select all fills the remaining room and says what did not
 * fit, and an unticked slot cannot join a full selection. Reaching 129 slots for real means
 * 129 checkouts, so the pool is routed; the preview behind it is the real daemon's, and
 * since none of these ids exist there it also proves a selection that lost every slot gets
 * a blocked dialog rather than an error.
 */
test("bulk selection stops at 128 slots and says so", async ({ dashboard, daemon }) => {
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "selection limit template" },
  });
  expect(acquired.status()).toBe(201);
  const current = await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json() as WorktreeInventory;
  const pool = current.repositories[0]!;
  const template = pool.slots[0]!;
  const slots = Array.from({ length: 129 }, (_, index) => ({
    ...template,
    id: `limit-slot-${index + 1}`,
    ordinal: index + 1,
    state: "available",
    owner: null,
    path: `${pool.poolPath}/${index + 1}/demo-repo`,
    actions: ["destroy" as const],
  }));
  await dashboard.route("**/api/worktrees", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      ...current,
      repositories: [{
        ...pool,
        policy: { ...pool.policy, maxSlots: 128 },
        counts: { total: 129, leased: 0, available: 129, quarantined: 0, overCapacity: 1 },
        slots,
      }],
      operations: [],
    } satisfies WorktreeInventory),
  }));
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const row = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = row.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();

  await row.getByRole("button", { name: "Select all slots" }).click();
  const bulk = dashboard.getByRole("region", { name: "Bulk destroy selection" });
  await expect(bulk.getByText("128 slots selected")).toBeVisible();
  await expect(bulk.getByText("Limit of 128 reached; 1 slot was not added")).toBeVisible();
  await shoot(dashboard, "23-bulk-selection-limit");

  // The slot that did not fit is the pool's last; it cannot be ticked while the selection is full.
  const more = row.getByRole("button", { name: /^Show more slots/ });
  while (await more.count() > 0) await more.click();
  const last = row.getByRole("checkbox", { name: "Select slot 129 for bulk destroy" });
  await expect(last).not.toBeChecked();
  await expect(last).toBeDisabled();
  // Unticking frees room, and the freed room can be taken by the slot that was left out.
  await row.getByRole("checkbox", { name: "Select slot 1 for bulk destroy" }).uncheck();
  await expect(bulk.getByText("127 slots selected")).toBeVisible();
  await expect(bulk.getByText(/Limit of 128 reached/)).toHaveCount(0);
  await last.check();
  await expect(bulk.getByText("128 slots selected")).toBeVisible();

  const previewed = dashboard.waitForRequest((request) => request.url().endsWith("/api/worktrees/actions/preview"));
  await bulk.getByRole("button", { name: "Destroy selected" }).click();
  expect(((await previewed).postDataJSON() as { target: { slotIds: string[] } }).target.slotIds).toHaveLength(128);
  const preview = dashboard.getByRole("dialog", { name: "destroy worktree preview" });
  await expect(preview.getByRole("heading", { name: "Destroy 128 selected worktrees" })).toBeVisible();
  await expect(preview.getByText("128 selected slots no longer exist; clear the selection and choose again.")).toBeVisible();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeDisabled();
  await shoot(dashboard, "24-bulk-preview-all-selected-gone");
  await preview.getByRole("button", { name: "Cancel" }).click();
});


test("Reconcile recovers a safe quarantine for prune and preserves dirty work", async ({ dashboard, daemon }) => {
  const leases: Array<{ path: string; leaseId: string }> = [];
  for (const label of ["recoverable quarantine", "dirty quarantine"]) {
    const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label },
    });
    expect(response.status()).toBe(201);
    leases.push(await response.json());
  }
  for (const lease of leases) {
    const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
      data: { leaseId: lease.leaseId },
    });
    expect(returned.ok()).toBe(true);
    // Seed the historical failure; live process inspection itself is not reproduced here.
    // It is a failed observation, the one category Reconcile may recover.
    withDaemonDb(daemon, (db) => {
      expect(Number(db.prepare(`UPDATE worktree_slots SET state = 'quarantined',
        version = version + 1, quarantine_reason = 'slot process occupancy is unknown',
        quarantine_category = 'observation', quarantined_at = ?,
        last_error = 'process-list timeout' WHERE last_released_lease_id = ? AND state = 'available'`
      ).run(Date.now(), lease.leaseId).changes)).toBe(1);
    });
  }
  const [safe, dirty] = leases as [typeof leases[number], typeof leases[number]];
  writeFileSync(join(dirty.path, "unfinished.txt"), "keep this work\n");
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const safeRow = pool.locator(".wt-slot", { hasText: safe.path });
  const dirtyRow = pool.locator(".wt-slot", { hasText: dirty.path });
  await expect(safeRow.getByText("quarantined", { exact: true })).toBeVisible();
  await pool.getByRole("button", { name: "Preview safe prune" }).click();
  const prune = dashboard.getByRole("dialog", { name: "prune worktree preview" });
  await expect(prune.getByRole("button", { name: "Execute" })).toBeDisabled();
  await expectContentClearsBorder(prune);
  await prune.getByRole("button", { name: "Cancel" }).click();

  await pool.getByRole("button", { name: "Reconcile", exact: true }).click();
  const reconcile = dashboard.getByRole("dialog", { name: "reconcile worktree preview" });
  await expectContentClearsBorder(reconcile);
  await reconcile.getByRole("button", { name: "Execute" }).click();
  await expect(reconcile).toHaveCount(0);
  await expect(safeRow.getByText("available", { exact: true })).toBeVisible({ timeout: EXECUTES_MS });
  await expect(dirtyRow.getByText("quarantined", { exact: true })).toBeVisible();
  expect(existsSync(safe.path)).toBe(true);
  await shoot(dashboard, "15-quarantine-recovered-dirty-preserved");

  const response = dashboard.waitForResponse((result) => result.url().endsWith("/api/worktrees/actions/preview"));
  await pool.getByRole("button", { name: "Preview safe prune" }).click();
  const preview = await (await response).json() as WorktreeActionPreview;
  expect(preview.affected.map((item) => item.path)).toEqual([safe.path]);
  expect(preview.requiredAcknowledgements).toEqual([]);
  await expect(prune.getByRole("button", { name: "Execute" })).toBeEnabled();
  await shoot(dashboard, "16-recovered-safe-prune-preview");
  await prune.getByRole("button", { name: "Execute" }).click();
  await expect(safeRow).toHaveCount(0, { timeout: EXECUTES_MS });
  expect(existsSync(safe.path)).toBe(false);
  expect(existsSync(join(dirty.path, "unfinished.txt"))).toBe(true);
  await expect(dirtyRow.getByText("quarantined", { exact: true })).toBeVisible();
});


test("Settings identifies the process blocking a native worktree return", async ({ dashboard, daemon }) => {
  const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "blocked return diagnostic" },
  });
  expect(response.status()).toBe(201);
  const lease = await response.json() as { path: string; leaseId: string };
  const occupant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: lease.path, stdio: "ignore",
  });
  await once(occupant, "spawn");
  try {
    await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
    const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
    const disclosure = pool.getByRole("button", { name: /demo-repo/ });
    if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
    await expect(pool.getByText(new RegExp(`PID ${occupant.pid} .*node`))).toBeVisible();
    await pool.getByRole("button", { name: "Return", exact: true }).click();
    const preview = dashboard.getByRole("dialog", { name: "return worktree preview" });
    await expectContentClearsBorder(preview);
    await expect(preview.getByRole("button", { name: "Execute" })).toBeDisabled();
    await preview.getByRole("button", { name: "Cancel" }).click();
    await pool.getByText(new RegExp(`PID ${occupant.pid} .*node`)).click();
    await expect(dashboard.getByRole("tooltip")).toHaveCount(0);
    await shoot(dashboard, "16-blocking-process-identity");
  } finally {
    const exited = once(occupant, "exit");
    occupant.kill("SIGKILL");
    await exited;
  }
  const returned = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
    data: { leaseId: lease.leaseId },
  });
  expect(returned.ok()).toBe(true);
});


test("Reconcile survives a transient process scan failure through Settings", async ({ dashboard, daemon }) => {
  // Fail the real daemon's subprocess boundary, not an inventory response or stored slot.
  // The override belongs only to this fixture daemon and delegates to real ps when healthy.
  const marker = join(daemon.home, "fail-process-scan");
  const attempts = join(daemon.home, "failed-process-scans.jsonl");
  const wrapper = join(daemon.home, "controlled-ps.cjs");
  writeFileSync(wrapper, `#!${process.execPath}
const { existsSync, appendFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
if (existsSync(${JSON.stringify(marker)})) {
  appendFileSync(${JSON.stringify(attempts)}, JSON.stringify(process.argv.slice(2)) + "\\n");
  process.stderr.write("injected transient process scan failure\\n");
  process.exit(1);
}
const result = spawnSync(${JSON.stringify(process.platform === "darwin" ? "/bin/ps" : "/usr/bin/ps")}, process.argv.slice(2), { stdio: "inherit" });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  await daemon.shutdown();
  await daemon.restart({ MISSION_PS_BIN: wrapper });
  const leases: Array<{ path: string; leaseId: string }> = [];
  for (const label of ["idle slot one", "idle slot two", "live manual lease"]) {
    const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label },
    });
    expect(response.status()).toBe(201);
    leases.push(await response.json());
  }
  for (const lease of leases.slice(0, 2)) {
    expect((await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
      data: { leaseId: lease.leaseId },
    })).ok()).toBe(true);
  }
  const inventory = async () => await (await dashboard.request.get(`${daemon.baseURL}/api/worktrees`)).json() as WorktreeInventory;
  const observedPool = async () => (await inventory()).repositories.find((repo) => repo.slots.some((slot) => slot.path === leases[0]!.path))!;
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const rows = leases.map((lease) => pool.locator(".wt-slot", { hasText: lease.path }));
  const reconcile = async () => {
    const before = (await observedPool()).lastReconciledAt ?? 0;
    await pool.getByRole("button", { name: "Reconcile", exact: true }).click();
    const preview = dashboard.getByRole("dialog", { name: "reconcile worktree preview" });
    await expectContentClearsBorder(preview);
    await preview.getByRole("button", { name: "Execute" }).click();
    await expect(preview).toHaveCount(0);
    await expect.poll(async () => (await observedPool()).lastReconciledAt ?? 0, { timeout: EXECUTES_MS }).toBeGreaterThan(before);
  };
  writeFileSync(marker, "fail until removed");
  try {
    await reconcile();
    await expect(pool.getByText(/slot 1: slot process occupancy is unknown/)).toBeVisible();
    // Two ps commands per attempt, with the allocator's real retry before the verdict.
    expect(readFileSync(attempts, "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(4);
    await dashboard.getByRole("heading", { name: "Worktrees", exact: true }).click();
    await shoot(dashboard, "17-transient-scan-failed", true);
    for (const row of rows.slice(0, 2)) {
      await expect.soft(row.getByText("available", { exact: true })).toBeVisible({ timeout: 1_000 });
    }
    await expect.soft(rows[2]!.getByText("leased", { exact: true })).toBeVisible({ timeout: 1_000 });
  } finally {
    unlinkSync(marker);
  }
  await reconcile();
  // Wait for the browser's SSE-driven inventory refresh, not only the API observation.
  await expect(pool.getByText("processes unknown", { exact: true })).toHaveCount(0);
  for (const row of rows.slice(0, 2)) await expect(row.getByText("available", { exact: true })).toBeVisible();
  await expect.soft(rows[2]!.getByText("leased", { exact: true })).toBeVisible({ timeout: 1_000 });
  await dashboard.getByRole("heading", { name: "Worktrees", exact: true }).click();
  await shoot(dashboard, "18-transient-scan-recovered", true);
  const reused = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "reuse after transient scan failure" },
  });
  expect(reused.status()).toBe(201);
  expect(leases.slice(0, 2).map((lease) => lease.path)).toContain((await reused.json()).path);
  expect((await observedPool()).slots).toHaveLength(3);
});


test("Settings shows when each slot was quarantined and which ones Reconcile can bring back", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  const acquire = async (label: string) => {
    const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label },
    });
    expect(response.status()).toBe(201);
    return await response.json() as { path: string; leaseId: string };
  };
  const transient = await acquire("transient quarantine");
  const dirty = await acquire("dirty quarantine");
  const legacy = await acquire("legacy quarantine");
  for (const lease of [transient, dirty, legacy]) {
    expect((await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
      data: { leaseId: lease.leaseId },
    })).ok()).toBe(true);
  }

  // The field failure, three hours ago: a killed process listing quarantined an idle slot. No
  // fixture can kill the real listing at the right moment, so only this row is seeded.
  const threeHoursAgo = Date.now() - 3 * 3_600_000;
  withDaemonDb(daemon, (db) => {
    expect(Number(db.prepare(`UPDATE worktree_slots SET state = 'quarantined', version = version + 1,
      quarantine_reason = 'slot process occupancy is unknown', quarantine_category = 'observation',
      quarantined_at = ?, last_error = 'cwd/process listing was killed before it answered'
      WHERE last_released_lease_id = ? AND state = 'available'`).run(threeHoursAgo, transient.leaseId).changes)).toBe(1);
    // A quarantine an older build wrote: its reason survived the upgrade, but no category was
    // ever recorded for it and no time either. The upgrade cannot invent either one.
    expect(Number(db.prepare(`UPDATE worktree_slots SET state = 'quarantined', version = version + 1,
      quarantine_reason = 'available slot HEAD moved outside an allocator transition',
      quarantine_category = NULL, quarantined_at = NULL
      WHERE last_released_lease_id = ? AND state = 'available'`).run(legacy.leaseId).changes)).toBe(1);
  });
  // The other is real: the next acquire screens the dirty idle slot, quarantines it as a
  // positively bad fact, and grants a fresh slot instead.
  writeFileSync(join(dirty.path, "unfinished.txt"), "someone's work\n");
  const quarantinedFrom = Date.now();
  const fresh = await acquire("granted beside the quarantines");
  expect([transient.path, dirty.path, legacy.path]).not.toContain(fresh.path);

  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const transientRow = pool.locator(".wt-slot", { hasText: transient.path });
  const dirtyRow = pool.locator(".wt-slot", { hasText: dirty.path });
  const legacyRow = pool.locator(".wt-slot", { hasText: legacy.path });
  // The legacy row says the time was not recorded, beside its reason, rather than inventing one.
  await expect(legacyRow.getByText("quarantined", { exact: true })).toBeVisible();
  await expect(legacyRow.getByText("available slot HEAD moved outside an allocator transition")).toBeVisible();
  await expect(legacyRow.getByText("Quarantine time not recorded", { exact: true })).toBeVisible();
  await expect(legacyRow.locator("time")).toHaveCount(0);
  await expect(legacyRow.getByText("Rebuilt automatically in the background", { exact: true })).toBeVisible();

  await expect(transientRow.getByText("quarantined", { exact: true })).toBeVisible();
  await expect(transientRow.getByText("slot process occupancy is unknown")).toBeVisible();
  await expect(transientRow.getByText("Quarantined 3h ago", { exact: true })).toBeVisible();
  await expect(transientRow.locator("time")).toHaveAttribute("datetime", new Date(threeHoursAgo).toISOString());
  await expect(transientRow.getByText("Reconcile returns it once re-proven", { exact: true })).toBeVisible();

  await expect(dirtyRow.getByText("quarantined", { exact: true })).toBeVisible();
  await expect(dirtyRow.getByText("available slot has dirty or untracked work")).toBeVisible();
  await expect(dirtyRow.getByText(/^Quarantined (just now|\d+s ago)$/)).toBeVisible();
  await expect(dirtyRow.getByText("Needs operator action", { exact: true })).toBeVisible();
  const dirtyAt = Date.parse(await dirtyRow.locator("time").getAttribute("datetime") ?? "");
  expect(dirtyAt).toBeGreaterThanOrEqual(quarantinedFrom - 1_000);
  expect(dirtyAt).toBeLessThanOrEqual(Date.now());
  // The absolute time is one hover away, for a quarantine read days later.
  const absolute = await dashboard.evaluate((at) => new Date(at).toLocaleString(), dirtyAt);
  await expect(dirtyRow.locator("time")).toHaveAccessibleDescription(absolute);
  await dirtyRow.locator("time").hover();
  await expect(dashboard.locator(".tooltip")).toHaveText(absolute);
  await dashboard.mouse.move(0, 0);
  await dashboard.getByRole("heading", { name: "Worktrees", exact: true }).click();
  await dirtyRow.scrollIntoViewIfNeeded();
  await shoot(dashboard, "25-quarantine-time-and-recoverability", true);

  await pool.getByRole("button", { name: "Reconcile", exact: true }).click();
  const reconcile = dashboard.getByRole("dialog", { name: "reconcile worktree preview" });
  await expectContentClearsBorder(reconcile);
  await reconcile.getByRole("button", { name: "Execute" }).click();
  await expect(reconcile).toHaveCount(0);

  // The transient one is re-proven and back; its quarantine record goes with it.
  await expect(transientRow.getByText("available", { exact: true })).toBeVisible({ timeout: EXECUTES_MS });
  await expect(transientRow.locator(".wt-quarantine")).toHaveCount(0);
  // The dirty one stays, and observing it again did not move the moment it entered.
  await expect(dirtyRow.getByText("quarantined", { exact: true })).toBeVisible();
  await expect(dirtyRow.locator("time")).toHaveAttribute("datetime", new Date(dirtyAt).toISOString());
  await expect(dirtyRow.getByText("Needs operator action", { exact: true })).toBeVisible();
  expect(readFileSync(join(dirty.path, "unfinished.txt"), "utf8")).toBe("someone's work\n");
  // An uncategorized legacy quarantine is never recovered, and Reconcile records no time for it.
  await expect(legacyRow.getByText("quarantined", { exact: true })).toBeVisible();
  await expect(legacyRow.getByText("Quarantine time not recorded", { exact: true })).toBeVisible();
  await dashboard.getByRole("heading", { name: "Worktrees", exact: true }).click();
  await dirtyRow.scrollIntoViewIfNeeded();
  await shoot(dashboard, "inspector-dirty-idle-held", true);

  expect((await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
    data: { leaseId: fresh.leaseId },
  })).ok()).toBe(true);
});

test("Recover previews state quarantine checks, preserves warm files and blocks dirty slots", async ({ dashboard, daemon }) => {
  const leases: Array<{ path: string; leaseId: string }> = [];
  for (const label of ["safe operator recovery", "dirty operator recovery"]) {
    const response = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
      data: { repositoryPath: daemon.repo, label },
    });
    expect(response.status()).toBe(201);
    leases.push(await response.json());
  }
  for (const lease of leases) {
    expect((await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, {
      data: { leaseId: lease.leaseId },
    })).ok()).toBe(true);
    withDaemonDb(daemon, (db) => {
      expect(Number(db.prepare(`UPDATE worktree_slots SET state = 'quarantined', version = version + 1,
        quarantine_reason = 'allocator HEAD false positive', quarantine_category = 'state', quarantined_at = ?
        WHERE last_released_lease_id = ? AND state = 'available'`).run(1_000, lease.leaseId).changes)).toBe(1);
    });
  }
  const [safe, dirty] = leases as [typeof leases[number], typeof leases[number]];
  writeFileSync(join(daemon.repo, ".git/info/exclude"), "node_modules/\n");
  mkdirSync(join(safe.path, "node_modules"), { recursive: true });
  writeFileSync(join(safe.path, "node_modules/warm"), "warm install");
  writeFileSync(join(dirty.path, "unfinished.txt"), "keep this work");
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const safeRow = pool.locator(".wt-slot", { hasText: safe.path });
  const dirtyRow = pool.locator(".wt-slot", { hasText: dirty.path });
  await safeRow.getByRole("button", { name: "Recover", exact: true }).click();
  const preview = dashboard.getByRole("dialog", { name: "recover worktree preview" });
  await expect(preview.getByText("allocator HEAD false positive", { exact: true })).toBeVisible();
  await expect(preview.getByText(/Category: state/)).toBeVisible();
  await expect(preview.getByText("Recorded HEAD: passed", { exact: true })).toBeVisible();
  await expect(preview.getByRole("checkbox")).toHaveCount(0);
  await expect(preview.getByRole("button", { name: "Execute" })).toBeEnabled();
  await expectContentClearsBorder(preview);
  await shoot(dashboard, "26-recover-safe-preview", true);
  await preview.getByRole("button", { name: "Execute" }).click();
  await expect(preview).toHaveCount(0);
  await expect(safeRow.getByText("available", { exact: true })).toBeVisible({ timeout: EXECUTES_MS });
  await expect(safeRow.getByRole("button", { name: "Recover", exact: true })).toHaveCount(0);
  expect(readFileSync(join(safe.path, "node_modules/warm"), "utf8")).toBe("warm install");
  await shoot(dashboard, "27-recover-warm-capacity", true);
  await dirtyRow.getByRole("button", { name: "Recover", exact: true }).click();
  await expect(preview.getByText("Clean tree: failed", { exact: true })).toBeVisible();
  await expect(preview.getByRole("button", { name: "Execute" })).toBeDisabled();
  await expect(preview.getByRole("checkbox")).toHaveCount(0);
  await expectContentClearsBorder(preview);
  await shoot(dashboard, "28-recover-dirty-blocked", true);
  await preview.getByRole("button", { name: "Cancel" }).click();
  expect(readFileSync(join(dirty.path, "unfinished.txt"), "utf8")).toBe("keep this work");
  const reuse = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "reuse recovered slot" },
  });
  expect(reuse.status()).toBe(201);
  expect((await reuse.json()).path).toBe(safe.path);
  expect(existsSync(join(safe.path, "node_modules/warm"))).toBe(false);
});


test("Destroy removes a stale task lease from a quarantined slot", async ({ dashboard, daemon }) => {
  const acquired = await dashboard.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, {
    data: { repositoryPath: daemon.repo, label: "stale reservation" },
  });
  expect(acquired.status()).toBe(201);
  const lease = await acquired.json() as { path: string; leaseId: string };
  // Model a legacy failed reservation whose task no longer exists. The lease remains on
  // the slot but the durable domain lookup positively proves that nobody refers to it.
  withDaemonDb(daemon, (db) => {
    expect(Number(db.prepare(`UPDATE worktree_slots SET state = 'quarantined',
      version = version + 1, active_owner_kind = 'task', active_owner_key = 'deleted-task:0',
      quarantine_reason = 'worktree reset failed', quarantine_category = NULL, quarantined_at = ?
      WHERE active_lease_id = ?`).run(Date.now(), lease.leaseId).changes)).toBe(1);
  });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const pool = dashboard.locator(".wt-pool", { hasText: "demo-repo" });
  const disclosure = pool.getByRole("button", { name: /demo-repo/ });
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  const slot = pool.locator(".wt-slot", { hasText: lease.path });
  await expect(slot.getByText("quarantined", { exact: true })).toBeVisible();
  await slot.getByRole("button", { name: "Destroy", exact: true }).click();
  const preview = dashboard.getByRole("dialog", { name: "destroy worktree preview" });
  await expect(preview.getByText(/Clears the stale lease/)).toBeVisible();
  await expect(preview.getByText(/Stops the task agent/)).toHaveCount(0);
  await expectContentClearsBorder(preview);
  await expect(preview.getByRole("button", { name: "Execute" })).toBeEnabled();
  await shoot(dashboard, "29-stale-lease-destroy-preview", true);
  await preview.getByRole("button", { name: "Execute" }).click();
  await expect(preview).toHaveCount(0);
  await expect.poll(() => existsSync(lease.path), { timeout: EXECUTES_MS }).toBe(false);
  await expect(slot).toHaveCount(0, { timeout: EXECUTES_MS });
  await disclosure.scrollIntoViewIfNeeded();
  await shoot(dashboard, "30-stale-lease-destroy-complete", true);
});
