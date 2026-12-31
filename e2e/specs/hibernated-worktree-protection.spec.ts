import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import type { WorktreeInventory } from "../../src/shared/worktrees.ts";

/**
 * End-to-end verification that a hibernated task's worktree is never offered for cleanup
 * in Settings > Worktrees (split view or classic panel), Attention Inbox, or automatic
 * background cleanup, is protected at every cleanup API boundary, and can still Resume
 * with uncommitted changes intact.
 */

const EVIDENCE = artifactsDir("hibernated-worktree-protection");

interface LiveSession {
  id: string;
  name: string;
  state: string;
  cwd: string | null;
  agentSessionId: string | null;
}

interface WireTask {
  id: string;
  title: string;
  status: string;
  sessionId: string | null;
  worktreePath: string | null;
  hibernation?: { sessionId: string; agentSessionId: string; failure: { reason: string } | null } | null;
}

async function sessions(daemon: DaemonHandle): Promise<LiveSession[]> {
  return (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as LiveSession[];
}

async function putUi(daemon: DaemonHandle, body: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.ok, "the daemon accepted the UI preference").toBe(true);
}

async function dispatchIdle(page: Page, daemon: DaemonHandle, title: string): Promise<LiveSession> {
  const before = new Set((await sessions(daemon)).map((s) => s.id));
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(`${title}: say hello`);
  await dialog.getByRole("button", { name: /Backlog details/ }).click();
  await dialog.getByPlaceholder("summarized from the task if left blank").fill(title);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let fresh: LiveSession | undefined;
  await expect.poll(async () => {
    fresh = (await sessions(daemon)).find((s) => !before.has(s.id) && s.state !== "exited");
    return fresh?.cwd && fresh.agentSessionId ? fresh.state : "";
  }, { timeout: 60_000, message: `the dispatch for "${title}" settled idle` }).toBe("idle");
  return fresh!;
}

function boardCard(page: Page, name: string): Locator {
  return page.locator(".tile").filter({ has: page.locator(".tile-name", { hasText: name }) });
}

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`), animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/hibernated-worktree-protection/${name}.png`);
}

test("hibernated task worktree is hidden from cleanup UI, protected at every API boundary, and still resumes", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const session = await dispatchIdle(page, daemon, "Hibernated worktree guard");
  await putUi(daemon, { layout: "board" });
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible();

  const card = boardCard(page, session.name);
  await expect(card).toBeVisible();

  // Write an uncommitted file inside the task's worktree before hibernating
  const wipPath = join(session.cwd!, "hibernated-wip.txt");
  const wipText = `keep across cleanup ${Date.now()}\n`;
  writeFileSync(wipPath, wipText);

  // Hibernate the task via the Pause menu
  await card.getByRole("button", { name: "Pause controls: Running" }).click();
  const menu = page.getByRole("menu", { name: "Pause" });
  await menu.getByRole("menuitem", { name: /^Hibernate/ }).click();

  const shelf = page.getByRole("region", { name: "Hibernated tasks" });
  const hibCard = shelf.getByRole("listitem", { name: `Hibernated task: ${session.name}` });
  await expect(hibCard).toBeVisible();
  await expect(card).toHaveCount(0, { timeout: 30_000 });

  const tasks = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as WireTask[];
  const task = tasks.find((t) => t.hibernation?.sessionId === session.id)!;
  expect(task).toBeDefined();
  expect(task.status).toBe("hibernated");

  // Locate the hibernated task's slot in Settings > Worktrees inventory
  const inventory = (await (await page.request.get(`${daemon.baseURL}/api/worktrees`)).json()) as WorktreeInventory;
  const repoView = inventory.repositories.find((r) => r.slots.some((s) => s.path === session.cwd))!;
  expect(repoView).toBeDefined();
  const slot = repoView.slots.find((s) => s.path === session.cwd)!;
  expect(slot.owner?.hibernated).toBe(true);
  expect(slot.actions).toEqual([]);

  // Open Settings > Worktrees (Split View) and verify no cleanup or bulk-select controls exist for the hibernated slot
  await page.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const search = page.getByRole("searchbox", { name: "Find a repository" });
  await expect(search).toBeVisible();
  await search.fill(repoView.name);
  const slotRow = page.getByRole("row", { name: `Worktree ${slot.ordinal}`, exact: true });
  await expect(slotRow).toBeVisible();
  await expect(slotRow).toContainText("Hibernated");
  await expect(slotRow).toContainText("Kept until resumed, cancelled, or deleted");
  await expect(slotRow.getByRole("checkbox")).toHaveCount(0);
  await expect(slotRow.getByRole("button", { name: /Stop task and free|Delete|Free|Release/ })).toHaveCount(0);

  // Open the row's overflow menu and verify no destructive cleanup action is offered
  await slotRow.getByRole("button", { name: `More actions for worktree ${slot.ordinal}` }).click();
  await expect(page.getByRole("menuitem", { name: /Delete|Free|Stop task/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Open the repository overflow menu and verify pool-wide "Delete all" is not offered while a hibernated slot is present
  await page.getByRole("button", { name: `More actions for ${repoView.name}` }).click();
  await expect(page.getByRole("menuitem", { name: /Delete all/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await shoot(page, "settings-worktrees-split-hibernated");

  // Switch to Classic Worktrees panel and verify it also omits Return, Destroy, bulk checkbox, and Destroy fixed pool set
  await setFeatureFlag(daemon.baseURL, "worktrees-split-view", false);
  const classicPool = page.locator(".wt-pool", { hasText: repoView.name });
  await expect(classicPool).toBeVisible();
  await classicPool.getByRole("button").first().click();
  await expect(classicPool).toContainText("Hibernated task. Kept until resumed, cancelled, or deleted.");
  await expect(classicPool.getByRole("checkbox", { name: `Select slot ${slot.ordinal} for bulk destroy` })).toHaveCount(0);
  await expect(classicPool.getByRole("button", { name: "Destroy fixed pool set" })).toHaveCount(0);
  await expect(classicPool.getByRole("button", { name: "Return", exact: true })).toHaveCount(0);
  await expect(classicPool.getByRole("button", { name: "Destroy", exact: true })).toHaveCount(0);
  await setFeatureFlag(daemon.baseURL, "worktrees-split-view", true);

  // Server cleanup endpoints must refuse directly at the point of removal
  const reclaimRes = await page.request.post(`${daemon.baseURL}/api/tasks/${encodeURIComponent(task.id)}/reclaim`);
  expect(reclaimRes.ok()).toBe(false);
  const previewDestroy = await page.request.post(`${daemon.baseURL}/api/worktrees/actions/preview`, {
    data: { action: "destroy", target: { kind: "slot", slotId: slot.id } },
  });
  expect(previewDestroy.ok()).toBe(true);
  const destroyBody = (await previewDestroy.json()) as { allowed: boolean; blockers: string[] };
  expect(destroyBody.allowed).toBe(false);
  expect(destroyBody.blockers.some((b) => /hibernated/i.test(b))).toBe(true);

  const previewPool = await page.request.post(`${daemon.baseURL}/api/worktrees/actions/preview`, {
    data: { action: "destroy", target: { kind: "pool", poolId: repoView.id } },
  });
  expect(previewPool.ok()).toBe(true);
  const poolBody = (await previewPool.json()) as { allowed: boolean; blockers: string[] };
  expect(poolBody.allowed).toBe(false);

  // Run automatic background cleanup sweep and confirm it leaves the worktree intact and adds no Inbox issue
  const sweepRes = await page.request.post(`${daemon.baseURL}/api/worktrees/automatic-cleanup/run`, { data: {} });
  expect(sweepRes.ok()).toBe(true);
  expect(existsSync(wipPath)).toBe(true);
  expect(readFileSync(wipPath, "utf8")).toBe(wipText);

  // Return to the board, verify no Session history card or Inbox cleanup card for the hibernated task, and Resume!
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.locator("main.board")).toBeVisible();
  await expect(page.locator(".mh-card", { hasText: session.name })).toHaveCount(0);
  await expect(hibCard).toBeVisible();
  await hibCard.getByRole("button", { name: "Resume" }).click();

  await expect(boardCard(page, session.name)).toBeVisible({ timeout: 60_000 });
  expect(existsSync(wipPath)).toBe(true);
  expect(readFileSync(wipPath, "utf8")).toBe(wipText);
  expect(
    execFileSync("git", ["-C", session.cwd!, "status", "--porcelain", "--", "hibernated-wip.txt"], { encoding: "utf8" }),
  ).toContain("hibernated-wip.txt");
});
