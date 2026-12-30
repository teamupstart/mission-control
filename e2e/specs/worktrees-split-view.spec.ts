import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { NativeWorktreeSlotView, WorktreeInventory } from "../../src/shared/worktrees.ts";
import { heldSlotFixture, quarantinedSlotFixture, repositoryFixture, slotFixture } from "../../test/helpers/worktree-inventory.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Settings > Worktrees with Simpler Worktrees settings on: three tabs, a searchable repository
 * list, plain-language actions and settings. Every action runs through the real daemon on real
 * checkouts; only the many-repository layout test draws a made-up inventory. The previous panel,
 * which stays while the preview is off, is covered by settings-worktrees.spec.ts. No agent is
 * launched, so no model tokens are spent.
 */

const FLAG = "worktrees-split-view";
const EVIDENCE = artifactsDir("worktrees-split-view");
/** An accepted action runs in the background, and freeing one is a real fetch and reset on disk. */
const RUNS_MS = 30_000;

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/worktrees-split-view/${name}.png`);
}

interface Lease { path: string; leaseId: string }

async function take(page: Page, daemon: DaemonHandle, repositoryPath: string, label: string): Promise<Lease> {
  const response = await page.request.post(`${daemon.baseURL}/api/worktrees/manual/acquire`, { data: { repositoryPath, label } });
  expect(response.status()).toBe(201);
  return await response.json() as Lease;
}

async function giveBack(page: Page, daemon: DaemonHandle, lease: Lease): Promise<void> {
  expect((await page.request.post(`${daemon.baseURL}/api/worktrees/manual/return`, { data: { leaseId: lease.leaseId } })).ok()).toBe(true);
}

async function readInventory(page: Page, daemon: DaemonHandle): Promise<WorktreeInventory> {
  return await (await page.request.get(`${daemon.baseURL}/api/worktrees`)).json() as WorktreeInventory;
}

async function numberOf(page: Page, daemon: DaemonHandle, lease: Lease): Promise<number> {
  const slots = (await readInventory(page, daemon)).repositories.flatMap((repo) => repo.slots);
  return slots.find((slot) => slot.path === lease.path)!.ordinal;
}

const repositories = (page: Page): Locator => page.getByRole("list", { name: "Repositories" });
const row = (page: Page, ordinal: number): Locator => page.getByRole("row", { name: `Worktree ${ordinal}`, exact: true });

test("an operator finds a repository and deletes, selects and releases its worktrees", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  const clean = await take(dashboard, daemon, daemon.repo, "clean one");
  const edited = await take(dashboard, daemon, daemon.repo, "edited one");
  const held = await take(dashboard, daemon, daemon.repo, "my scratch copy");
  const other = await take(dashboard, daemon, daemon.secondRepo, "other repository");
  for (const lease of [clean, edited, other]) await giveBack(dashboard, daemon, lease);
  writeFileSync(join(edited.path, "README.md"), "half-finished edit\n");
  const [cleanNo, editedNo, heldNo, otherNo] = await Promise.all([clean, edited, held, other].map((lease) => numberOf(dashboard, daemon, lease)));

  // On by default: the split view draws, and toggling off/on swaps the open page live.
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const search = dashboard.getByRole("searchbox", { name: "Find a repository" });
  await expect(search).toBeVisible();
  await expect(dashboard.locator(".wt-pool")).toHaveCount(0);
  await setFeatureFlag(daemon.baseURL, FLAG, false);
  await expect(dashboard.locator(".wt-pool", { hasText: "demo-repo" })).toBeVisible();
  await expect(search).toHaveCount(0);
  await setFeatureFlag(daemon.baseURL, FLAG, true);
  await expect(search).toBeVisible();
  await expect(dashboard.locator(".wt-pool")).toHaveCount(0);

  // Find the repository by typing part of its name; its worktrees open beside the list.
  await search.fill("demo");
  await expect(repositories(dashboard).getByRole("button")).toHaveCount(1);
  await expect(dashboard.getByRole("heading", { name: "demo-repo" })).toBeVisible();
  await expect(row(dashboard, cleanNo!)).toContainText("Nothing unsaved or unmerged");
  await expect(row(dashboard, editedNo!)).toContainText("Uncommitted files");
  await expect(row(dashboard, heldNo!)).toContainText("Taken by hand");
  await shoot(dashboard, "10-real-repository");

  // The one-click cleanup covers only the worktree with nothing in it, and says so first.
  await dashboard.getByRole("button", { name: "Delete 1 unused…" }).click();
  const unused = dashboard.getByRole("dialog", { name: "Delete 1 unused worktree in demo-repo?" });
  await expect(unused).toContainText("Nothing in it is unsaved or unmerged.");
  await expect(unused).toContainText("Your branches and commits, your main checkout, and every worktree in use or with work in it.");
  await expect(unused.getByRole("list", { name: "What this covers" }).getByRole("listitem")).toHaveCount(1);
  await expect(unused.getByText(clean.path, { exact: true })).toBeVisible();
  await expectContentClearsBorder(unused);
  await shoot(dashboard, "11-delete-unused-dialog");
  // Closing it does nothing.
  await dashboard.keyboard.press("Escape");
  await expect(unused).toHaveCount(0);
  await expect(dashboard).toHaveURL(/#\/settings\/worktrees/);
  expect(existsSync(clean.path)).toBe(true);
  await dashboard.getByRole("button", { name: "Delete 1 unused…" }).click();
  await unused.getByRole("button", { name: "Delete 1 worktree" }).click();
  await expect(unused).toHaveCount(0);
  await expect(row(dashboard, cleanNo!)).toHaveCount(0, { timeout: RUNS_MS });
  expect(existsSync(clean.path)).toBe(false);
  expect(existsSync(edited.path)).toBe(true);
  expect(existsSync(held.path)).toBe(true);

  // A selection holds across repositories, and unsaved files must be accepted before it runs.
  await dashboard.getByRole("checkbox", { name: `Select worktree ${editedNo}`, exact: true }).check();
  await search.fill("second");
  await expect(dashboard.getByRole("heading", { name: "second-repo" })).toBeVisible();
  await dashboard.getByRole("checkbox", { name: `Select worktree ${otherNo}`, exact: true }).check();
  const selection = dashboard.getByRole("region", { name: "Selected worktrees" });
  await expect(selection).toContainText("2 selected in demo-repo, second-repo");
  await selection.getByRole("button", { name: "Delete 2 worktrees…" }).click();
  const both = dashboard.getByRole("dialog", { name: "Delete 2 worktrees in 2 repositories?" });
  const confirm = both.getByRole("button", { name: "Delete 2 worktrees" });
  await expect(confirm).toBeDisabled();
  await expectContentClearsBorder(both);
  await both.getByRole("checkbox", { name: "Uncommitted files in these worktrees will be removed." }).check();
  await expect(confirm).toBeEnabled();
  await shoot(dashboard, "12-delete-selection-dialog");
  await confirm.click();
  await expect(selection).toHaveCount(0);
  await expect.poll(() => [edited.path, other.path].filter((path) => existsSync(path)), { timeout: RUNS_MS }).toEqual([]);
  expect(existsSync(held.path)).toBe(true);

  // The worktree someone holds is released, not deleted, and stays ready for the next task.
  await search.fill("demo");
  await row(dashboard, heldNo!).getByRole("button", { name: "Release…" }).click();
  const release = dashboard.getByRole("dialog", { name: `Release worktree #${heldNo} in demo-repo?` });
  await expect(release).toContainText("The folder, cleaned and ready for the next task.");
  await expectContentClearsBorder(release);
  await release.getByRole("button", { name: "Release worktree" }).click();
  await expect(row(dashboard, heldNo!)).toContainText("Ready for the next task", { timeout: RUNS_MS });
  expect(existsSync(held.path)).toBe(true);
});

test("an action whose worktree changed after it was shown does nothing and offers another review", async ({ dashboard, daemon }) => {
  await setFeatureFlag(daemon.baseURL, FLAG, true);
  const lease = await take(dashboard, daemon, daemon.repo, "changes under review");
  await giveBack(dashboard, daemon, lease);
  const ordinal = await numberOf(dashboard, daemon, lease);
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  await row(dashboard, ordinal).getByRole("button", { name: "Delete…" }).click();
  const dialog = dashboard.getByRole("dialog", { name: `Delete worktree #${ordinal} in demo-repo?` });
  await expect(dialog.getByRole("button", { name: "Delete worktree" })).toBeEnabled();
  writeFileSync(join(lease.path, "README.md"), "typed while the dialog was open\n");
  await dialog.getByRole("button", { name: "Delete worktree" }).click();
  // The daemon refuses at once or in its own recheck; either way the review is asked for again.
  await expect(dashboard.getByText(/^Something changed (since you opened this|after you confirmed, so this stopped early)\.$/)).toBeVisible({ timeout: RUNS_MS });
  expect(existsSync(lease.path)).toBe(true);
  await dashboard.getByRole("button", { name: "Review again" }).click();
  await expect(dialog.getByRole("checkbox", { name: "Uncommitted files in these worktrees will be removed." })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Delete worktree" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(existsSync(lease.path)).toBe(true);
});

/** Fourteen repositories, the size at which the previous panel took five screens. */
function manyRepositories(): WorktreeInventory["repositories"] {
  const build = (name: string, limit: number, used: number, unused: number, held = 0) => {
    const poolId = `pool-${name}`;
    const slots: NativeWorktreeSlotView[] = [
      ...Array.from({ length: used }, (_, at) => heldSlotFixture(at + 1, "Add retry budget to webhook sender", { poolId })),
      ...Array.from({ length: unused }, (_, at) => slotFixture(used + at + 1, { poolId, ...(at === 1 && { dirty: true }) })),
      ...Array.from({ length: held }, (_, at) => quarantinedSlotFixture(used + unused + at + 1, { poolId, quarantinedAt: Date.now() - 3_000_000 })),
    ];
    return repositoryFixture(name, slots, limit, { lastReconciledAt: Date.now() });
  };
  return [
    build("mission-control", 16, 13, 5, 1), build("payments-api", 8, 3, 4), build("web-storefront", 8, 2, 5, 1),
    build("mobile-app", 6, 2, 3), build("infra-terraform", 4, 0, 2), build("design-system", 6, 1, 2), build("docs-site", 4, 0, 1),
    build("data-pipeline", 6, 2, 0), build("auth-service", 6, 1, 3), build("search-indexer", 4, 0, 2), build("notifications", 4, 1, 1),
    build("billing-worker", 4, 0, 0), build("cli-tools", 4, 0, 1), build("ml-ranking", 6, 2, 1),
  ];
}

test("the repository open by default stays open once it no longer needs a decision", async ({ dashboard, daemon }) => {
  await setFeatureFlag(daemon.baseURL, FLAG, true);
  let settled = false;
  await dashboard.route("**/api/worktrees", async (route) => {
    const real = await (await route.fetch()).json() as WorktreeInventory;
    const zebra = repositoryFixture("zebra", settled ? [slotFixture(1)] : [slotFixture(1), quarantinedSlotFixture(2)]);
    await route.fulfill({ json: { ...real, repositories: [repositoryFixture("alpha", [slotFixture(1)]), zebra] } });
  });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const list = repositories(dashboard).getByRole("button");
  await expect(list.first()).toContainText("zebra");
  await expect(row(dashboard, 2)).toBeVisible();

  settled = true;
  await dashboard.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(list.first()).toContainText("alpha");
  await expect(dashboard.getByRole("heading", { name: "zebra", exact: true })).toBeVisible();
  await expect(row(dashboard, 2)).toHaveCount(0);

  // A link into this tab clears a search left in it, which would otherwise hide repositories.
  const search = dashboard.getByRole("searchbox", { name: "Find a repository" });
  await search.fill("alpha");
  await expect(list).toHaveCount(1);
  await dashboard.keyboard.press("Meta+k");
  await dashboard.getByRole("combobox", { name: "Search everything" }).fill("Repository worktrees");
  await dashboard.getByRole("option", { name: /Repository worktrees/ }).click();
  await expect(search).toHaveValue("");
  await expect(list).toHaveCount(2);
});

test("fourteen repositories are searched, filtered and walked by keyboard without scrolling the page", async ({ dashboard, daemon }) => {
  await setFeatureFlag(daemon.baseURL, FLAG, true);
  await dashboard.route("**/api/worktrees", async (route) => {
    const real = await (await route.fetch()).json() as WorktreeInventory;
    await route.fulfill({ json: { ...real, repositories: manyRepositories() } });
  });
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const list = repositories(dashboard);
  await expect(list.getByRole("button")).toHaveCount(14);
  // What needs a decision comes first and is already open, with its worktrees on the first screen.
  await expect(list.getByRole("button").first()).toContainText("mission-control");
  await expect(dashboard.getByRole("heading", { name: "mission-control", exact: true })).toBeInViewport();
  await expect(row(dashboard, 19)).toBeInViewport();
  await expect(list).toBeInViewport({ ratio: 0.95 });
  await expect(dashboard.getByText("2 over the limit of 16.")).toBeVisible();
  await shoot(dashboard, "01-repositories");

  // Filters say how many they hold, and an empty one explains itself.
  const filters = dashboard.getByRole("group", { name: "Show repositories" });
  await filters.getByRole("button", { name: /^Needs attention/ }).click();
  await expect(list.getByRole("button")).toHaveCount(2);
  await expect(filters.getByRole("button", { name: "Needs attention 2" })).toHaveAttribute("aria-pressed", "true");
  await filters.getByRole("button", { name: /^All/ }).click();

  // Search, then the arrow keys and Enter, reach a repository without the mouse.
  const search = dashboard.getByRole("searchbox", { name: "Find a repository" });
  await search.fill("zzz");
  await expect(list).toContainText('No repository matches "zzz".');
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await expect(dashboard).toHaveURL(/#\/settings\/worktrees/);
  await search.fill("in");
  await search.press("ArrowDown");
  await dashboard.keyboard.press("ArrowDown");
  const second = list.getByRole("button").nth(1);
  await expect(second).toBeFocused();
  await dashboard.keyboard.press("Enter");
  await expect(second).toHaveAttribute("aria-current", "true");
  await shoot(dashboard, "02-search");
  await search.fill("mission");

  // Each menu entry states its reach. Escape closes the menu and stays on the page.
  const more = dashboard.getByRole("button", { name: "More actions for mission-control" });
  await more.click();
  await expect(dashboard.getByRole("menuitem", { name: "Delete all 19 worktrees…" })).toContainText("Stops 13 tasks first. Your main checkout stays");
  await expect(dashboard.getByRole("menuitem", { name: "Recheck status…" })).toContainText("Deletes nothing");
  await shoot(dashboard, "03-repository-menu");
  await dashboard.keyboard.press("Escape");
  await expect(dashboard.getByRole("menuitem")).toHaveCount(0);
  await expect(more).toBeFocused();
  await expect(dashboard).toHaveURL(/#\/settings\/worktrees/);

  // One worktree's folder and commit are a click away, never in the row.
  await dashboard.getByRole("button", { name: "Details of worktree 14", exact: true }).click();
  await expect(dashboard.getByText("/state/pools/pool-mission-control/14/checkout")).toBeVisible();
  await dashboard.getByRole("checkbox", { name: "Select worktree 14", exact: true }).check();
  await expect(dashboard.getByRole("region", { name: "Selected worktrees" })).toBeInViewport();
  await shoot(dashboard, "04-details-and-selection");

  // A narrow window stacks the two panes and never scrolls sideways.
  await dashboard.setViewportSize({ width: 700, height: 900 });
  await expect(dashboard.getByRole("heading", { name: "mission-control", exact: true })).toBeVisible();
  expect(await dashboard.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await dashboard.getByRole("heading", { name: "mission-control", exact: true }).evaluate((element) => element.scrollIntoView({ block: "start" }));
  await shoot(dashboard, "05-narrow");
});

test("settings have their own tab, save on their own, and search opens the right one", async ({ dashboard, daemon }) => {
  await setFeatureFlag(daemon.baseURL, FLAG, true);
  const lease = await take(dashboard, daemon, daemon.repo, "settings fixture");
  await giveBack(dashboard, daemon, lease);
  const config = async () => (await readInventory(dashboard, daemon)).config;
  await dashboard.setViewportSize({ width: 1440, height: 900 });

  // ⌘K lands on the tab that holds the setting it found.
  await dashboard.goto(`${daemon.baseURL}/#/settings/display`);
  await dashboard.keyboard.press("Meta+k");
  await dashboard.getByRole("combobox", { name: "Search everything" }).fill("Worktree policy");
  await dashboard.getByRole("option", { name: /Worktree policy/ }).click();
  const tabs = dashboard.getByRole("tablist", { name: "Worktree views" });
  await expect(tabs.getByRole("tab", { name: "Settings", exact: true })).toHaveAttribute("aria-selected", "true");
  const limit = dashboard.getByRole("spinbutton", { name: "Worktrees per repository" });
  await expect(limit).toBeVisible();
  await shoot(dashboard, "20-settings");

  // Typing does not save. Save does, and a refused save puts the saved value back in reach.
  const before = (await config()).maxSlots;
  await limit.fill("0");
  await expect(dashboard.getByText("Enter a whole number from 1 to 128.")).toBeVisible();
  await expect(dashboard.getByRole("button", { name: "Save Worktrees per repository" })).toBeDisabled();
  await limit.fill("9");
  expect((await config()).maxSlots).toBe(before);
  await limit.press("Enter");
  await expect.poll(async () => (await config()).maxSlots).toBe(9);
  await expect(dashboard.getByRole("button", { name: "Save Worktrees per repository" })).toHaveCount(0);
  await dashboard.getByRole("radiogroup", { name: "Automatic cleanup mode" }).getByText("Preview only").click();
  await expect.poll(async () => (await config()).automaticCleanup.mode).toBe("dry-run");
  await expect(dashboard.getByText("Reports what it would clean up. Deletes nothing.")).toBeVisible();
  await dashboard.getByRole("switch", { name: "Keep worktrees until I turn this off" }).check();
  await expect.poll(async () => (await config()).automaticCleanup).toEqual({ mode: "dry-run", holdDays: 3, pauseRetention: true });

  // One repository's own limit sits with that repository, and Use defaults removes it.
  await tabs.getByRole("tab", { name: /^Repositories/ }).click();
  await dashboard.getByRole("tab", { name: "Repository settings" }).click();
  await dashboard.getByRole("spinbutton", { name: "Worktree limit" }).fill("4");
  await dashboard.getByRole("button", { name: "Save Worktree limit" }).click();
  await expect.poll(async () => Object.values((await config()).repositories).map((entry) => entry.maxSlots)).toEqual([4]);
  await dashboard.getByRole("button", { name: "Edit kept paths" }).click();
  await dashboard.getByRole("textbox", { name: "Paths to keep, one per line" }).fill("node_modules");
  // While it saves, nothing can be typed that the saved answer would then replace.
  let finishSave = (): void => {};
  const held = new Promise<void>((resolve) => { finishSave = resolve; });
  await dashboard.route("**/api/worktrees/config", async (route) => { await held; await route.continue(); });
  await dashboard.getByRole("button", { name: "Save paths" }).click();
  await expect(dashboard.getByRole("textbox", { name: "Paths to keep, one per line" })).toBeDisabled();
  await expect(dashboard.getByRole("button", { name: "Saving…" })).toBeDisabled();
  finishSave();
  await expect(dashboard.getByText("Kept so the next task starts faster:")).toBeVisible();
  await shoot(dashboard, "21-repository-settings");
  await dashboard.getByRole("button", { name: "Use defaults" }).click();
  await expect.poll(async () => (await config()).repositories).toEqual({});
  await expect(dashboard.getByRole("spinbutton", { name: "Worktree limit" })).toHaveValue("9");
});

test("Cleanup lists leftover folders, deletes one after review, and Storage links straight to it", async ({ dashboard, daemon }) => {
  await setFeatureFlag(daemon.baseURL, FLAG, true);
  // What a crashed check leaves behind: long enough ago that it may be offered for deletion.
  const leftover = join(daemon.home, "check-worktrees", "attempt-crashed");
  mkdirSync(join(leftover, "observability"), { recursive: true });
  const kept = join(daemon.home, "check-worktrees", "attempt-kept");
  mkdirSync(join(kept, "observability"), { recursive: true });
  const hourAgo = Date.now() / 1000 - 3600;
  for (const path of [leftover, kept]) utimesSync(path, hourAgo, hourAgo);

  await dashboard.setViewportSize({ width: 1440, height: 900 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const tab = dashboard.getByRole("tab", { name: /^Cleanup/ });
  await tab.click();
  const group = dashboard.getByRole("region", { name: "Leftover folders" });
  await expect(group.getByRole("listitem").filter({ hasText: "attempt-crashed" })).toContainText("Empty folder");
  await shoot(dashboard, "30-cleanup");
  await group.getByRole("button", { name: "Delete attempt-crashed…" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Delete 1 leftover folder?" });
  await expect(dialog.getByText(leftover, { exact: true })).toBeVisible();
  await expectContentClearsBorder(dialog);
  await shoot(dashboard, "31-delete-leftover-dialog");
  await dialog.getByRole("button", { name: "Delete 1 folder" }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => existsSync(leftover), { timeout: RUNS_MS }).toBe(false);
  expect(existsSync(kept)).toBe(true);

  // Storage hands off to the same list, which is on the Cleanup tab here.
  await dashboard.goto(`${daemon.baseURL}/#/settings/storage`);
  await dashboard.getByRole("button", { name: /Measure (now|again)/ }).click();
  await dashboard.getByRole("button", { name: "Open Leftover checkouts" }).click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(group.getByRole("listitem").filter({ hasText: "attempt-kept" })).toBeVisible();
});

test("a cleanup case dismissed in the Inbox is reopened from Cleanup, where the Inbox link leads", async ({ dashboard, daemon }) => {
  // A move into the holding area that never finished: a case a person has to settle.
  const heldAt = Date.now();
  const id = `${heldAt}-a0000000`;
  const entry = join(daemon.home, "worktree-holding", id);
  const originalPath = join(daemon.home, "worktrees", "interrupted-checkout");
  mkdirSync(join(entry, "content"), { recursive: true });
  writeFileSync(join(entry, "manifest.json"), JSON.stringify({
    version: 1, id, kind: "checkout", class: "task-checkout", originalPath, source: originalPath,
    repoRoot: null, heldAt, purgeAt: heldAt + 86_400_000, bytes: 0, state: "moving",
  }));
  await setFeatureFlag(daemon.baseURL, FLAG, true);
  await setFeatureFlag(daemon.baseURL, "inbox-title-bar", true);
  await setFeatureFlag(daemon.baseURL, "worktree-cleanup-recovery", true);
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  const inboxButton = (count: number) => dashboard.getByRole("button", { name: new RegExp(`^Inbox, ${count} to answer`) });
  await expect(inboxButton(1)).toBeVisible();
  await inboxButton(1).click();
  const card = dashboard.getByRole("region", { name: "Worktree cleanup" });
  await expect(card).toContainText("interrupted-checkout");

  // The card's link opens the tab where its cases are.
  await card.getByRole("button", { name: "Settings > Worktrees" }).last().click();
  await expect(dashboard.getByRole("tab", { name: /^Cleanup/ })).toHaveAttribute("aria-selected", "true");
  const cases = dashboard.getByRole("region", { name: "Cleanup cases" });
  await expect(cases).toContainText("interrupted-checkout");
  await expect(cases).toContainText("Dismissing one there only hides it.");
  await expect(cases.getByRole("button", { name: "Show in Inbox" })).toHaveCount(0);

  // Dismissing hides it from the Inbox only. Cleanup still lists it and puts it back.
  await inboxButton(1).click();
  await card.getByRole("button", { name: /Dismiss Worktree cleanup/i }).click();
  await dashboard.getByRole("menuitem", { name: "Until something changes" }).click();
  await expect(card).toHaveCount(0);
  await dashboard.getByRole("dialog", { name: "Attention inbox" }).getByRole("button", { name: "Close (esc)" }).click();
  await expect(inboxButton(0)).toBeVisible();
  await expect(cases).toContainText("interrupted-checkout");
  await cases.scrollIntoViewIfNeeded();
  await shoot(dashboard, "32-dismissed-case");
  await cases.getByRole("button", { name: "Show in Inbox" }).click();
  await expect(inboxButton(1)).toBeVisible();
  await expect(cases.getByRole("button", { name: "Show in Inbox" })).toHaveCount(0);
  expect(existsSync(join(entry, "manifest.json"))).toBe(true);
});

test("the feature flag's own switch turns the new layout off and back on", async ({ dashboard, daemon }) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await dashboard.getByRole("button", { name: /Advanced/ }).click();
  const flag = (state: "on" | "off") => dashboard.getByRole("button", { name: `Simpler Worktrees settings: ${state}`, exact: true });
  await expect(flag("on")).toBeVisible();
  await flag("on").click();
  await expect(flag("off")).toBeVisible();
  await dashboard.getByRole("tab", { name: "Worktrees", exact: true }).click();
  await expect(dashboard.getByRole("tablist", { name: "Worktree views" })).toHaveCount(0);
  await expect(dashboard.getByRole("heading", { name: "Pools" })).toBeVisible();
  await dashboard.getByRole("tab", { name: "Feature flags" }).click();
  await dashboard.getByRole("button", { name: /Advanced/ }).click();
  await flag("off").click();
  await expect(flag("on")).toBeVisible();
  await dashboard.getByRole("tab", { name: "Worktrees", exact: true }).click();
  await expect(dashboard.getByRole("tablist", { name: "Worktree views" })).toBeVisible();
});
