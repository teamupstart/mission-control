import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { ResidentProfile } from "../../src/shared/residents.ts";
import type { WorktreeInventory } from "../../src/shared/worktrees.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import { beListener, enableVoice } from "../fixtures/voice.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * What an installation that never chose sees for these default-on flags,
 * and that an explicit off still wins. Every test starts from an untouched feature-flag config
 * and never switches one of the flags on. Each screenshot is taken before the assertions, so the
 * same spec run against the build before the graduation records what operators saw then.
 */

// The e2e fixture seeds a few unrelated flags off; this spec is about what an untouched install gets.
test.use({ shippedFlagDefaults: true });

const EVIDENCE = artifactsDir("flag-graduation-defaults");
const PHASE = process.env.MC_E2E_GRADUATION_PHASE ?? "after";

const GRADUATED = [
  { id: "managed-session-completion", label: "Managed session completion" },
  { id: "leftover-checkouts", label: "Leftover checkouts" },
  { id: "resident-card-names", label: "Resident names on cards" },
  { id: "resident-model-fallback", label: "Resident model fallback" },
  { id: "storage-ledger", label: "Storage usage ledger" },
  { id: "inbox-direct-answers", label: "Direct decision answers" },
  { id: "relayed-goal-amendments", label: "Relayed Goal amendments" },
  { id: "automatic-worktree-cleanup", label: "Automatic worktree cleanup" },
  { id: "gemini-integration", label: "Gemini via Antigravity CLI" },
  { id: "display-settings-hub", label: "Display settings hub" },
  { id: "pull-request-writing", label: "Pull request writing instructions" },
  { id: "resident-loop-settings", label: "Resident loop settings" },
  { id: "code-block-copy", label: "Copy button on code blocks" },
  { id: "worktrees-split-view", label: "Simpler Worktrees settings" },
  { id: "inbox-settings-hub", label: "Inbox settings hub" },
  { id: "report-briefs", label: "Report briefs" },
  { id: "reply-briefs", label: "Reply briefs" },
  { id: "work-streams", label: "Work streams" },
  { id: "task-source-sync-review", label: "Task source sync review" },
  { id: "github-kind-mapping-editor", label: "GitHub task kind mapping editor" },
  { id: "backlog-delete-close-source", label: "Close source item when deleting backlog tasks" },
  { id: "resident-standing-instructions", label: "Resident standing instructions" },
  { id: "workflow-mcp-authoring", label: "Workflow authoring through MCP" },
] as const;

async function shoot(target: Page | Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  const page = "page" in target ? target.page() : target;
  await page.mouse.move(0, 0);
  const path = `${EVIDENCE}${PHASE}-${name}.png`;
  if ("page" in target) await target.screenshot({ path, animations: "disabled" });
  else await target.screenshot({ path, animations: "disabled", fullPage: true });
  // oxlint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/flag-graduation-defaults/${PHASE}-${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

const setFlag = (daemon: DaemonHandle, id: string, enabled: boolean) =>
  api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");

async function untouched(daemon: DaemonHandle): Promise<void> {
  const { config } = await api<{ config: { enableAll: boolean; overrides: Record<string, boolean> } }>(daemon, "/api/feature-flags");
  expect(config.enableAll, "Enable all is off, as on an installation that is not on alpha").toBe(false);
  expect(config.overrides, "no flag has a stored choice").toEqual({});
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" }).toString().trim();
}

test("an untouched installation lists the graduated flags under Advanced, switched on, and an explicit off is counted there", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  await untouched(daemon);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const panel = page.getByRole("region", { name: "Feature flags" });
  const advanced = panel.getByRole("button", { name: /Advanced/ });
  await advanced.click();
  await expect(advanced).toHaveAttribute("aria-expanded", "true");
  await panel.getByRole("textbox", { name: "Filter feature flags" }).fill("");
  await shoot(page, "01-feature-flags-advanced");

  const defaults = page.locator("#feature-flags-advanced");
  for (const { label } of GRADUATED) {
    const toggle = defaults.getByRole("button", { name: `${label}: on`, exact: true });
    await expect(toggle, `${label} is listed under Advanced and on`).toHaveAttribute("aria-pressed", "true");
    await expect(defaults.locator(".feature-flag-row", { hasText: label }).getByText(/Opt-in/)).toHaveCount(0);
  }
  await expect(advanced).toContainText("0 turned off");
  await shoot(defaults.locator("xpath=.."), "01b-advanced-list");

  // An explicit off from the panel stays off and is counted; switching it back stores an on.
  await defaults.getByRole("button", { name: "Managed session completion: on", exact: true }).click();
  await expect(defaults.getByRole("button", { name: "Managed session completion: off", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(advanced).toContainText("1 turned off");
  const { config } = await api<{ config: { overrides: Record<string, boolean> } }>(daemon, "/api/feature-flags");
  expect(config.overrides["managed-session-completion"]).toBe(false);
});

test("a resident's saved name style shows on its Board card without switching the flag on, and an explicit off hides it", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await untouched(daemon);
  // Voice supplies the call sign. Use the fixture's opening-name routing for this card test.
  await enableVoice(daemon);
  const profile = await api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: { loop: { enabled: true },
    identity: { name: "Release Captain", description: "Cuts the weekly release", referenceName: "Marlowe" },
    persona: { personaId: "builtin:code-risk-reviewer" },
    board: { colorId: "violet", label: "CAP" },
  } });
  await api(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: profile.id });
  await expect.poll(async () => {
    const sessions = await api<{ state: string; task?: { kind?: string } }[]>(daemon, "/api/sessions");
    return sessions.find((session) => session.task?.kind === "resident")?.state ?? null;
  }, { timeout: 60_000, message: "the resident settled idle" }).toBe("idle");
  // A Subtitle style saved earlier, as by an operator who had tried the preview.
  await api(daemon, "/api/ui/config", { layout: "board", residentCardNameStyles: ["subtitle"] }, "PUT");
  const listener = await beListener(daemon);
  try {
    await page.reload();
    const tile = page.locator("main.board .tile.is-resident");
    await expect(tile).toHaveCount(1);
    await expect(tile.locator(".tile-name")).toHaveText('"Marlowe"');
    await shoot(tile, "02-resident-card");
    await expect(tile.locator(".tile-name-sub")).toHaveText("Release Captain");

    await page.evaluate(() => { window.location.hash = "#/settings/display"; });
    await openDisplaySection(page, "Board cards");
    const picker = page.locator('[data-anchor="display/board-card"]')
      .getByRole("group", { name: "Board card: Resident name with call sign" });
    await picker.scrollIntoViewIfNeeded();
    await shoot(picker.locator("xpath=.."), "03-display-picker");
    await expect(picker.getByRole("checkbox", { name: "Subtitle", exact: true })).toBeChecked();

    await setFlag(daemon, "resident-card-names", false);
    await expect(picker).toHaveCount(0);
    await page.evaluate(() => { window.location.hash = "#/"; });
    await expect(tile.locator(".tile-name")).toHaveText('"Marlowe"');
    await expect(tile.locator(".tile-name-sub")).toHaveCount(0);
  } finally {
    listener.stop();
  }
});

test("lease-owned slots keep preserved paths editable across reload", async ({ dashboard: page, daemon }) => {
  await api(daemon, "/api/worktrees/manual/acquire", { repositoryPath: daemon.repo, label: "prepared layer fixture" });
  await page.goto(`${daemon.baseURL}/#/settings/worktrees`);
  await expect(page.getByRole("heading", { name: "demo-repo", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Repository settings" }).click();
  await page.getByRole("button", { name: "Edit kept paths" }).click();
  const paths = page.getByRole("textbox", { name: "Paths to keep, one per line" });
  await expect(paths).toBeVisible();
  await paths.fill(".tools");
  const save = page.getByRole("button", { name: "Save paths" });
  await save.click();
  await expect(page.getByText("Kept so the next task starts faster:")).toBeVisible();
  await page.reload();
  await page.getByRole("tab", { name: "Repository settings" }).click();
  await page.getByRole("button", { name: "Edit kept paths" }).click();
  await expect(paths).toHaveValue(".tools");
});

test("Settings > Worktrees lists leftover checkouts without switching the flag on, removes nothing by itself, and an explicit off hides the list", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await untouched(daemon);
  // A native pool makes the seeded repository one Mission Control knows about.
  const lease = await api<{ leaseId: string }>(daemon, "/api/worktrees/manual/acquire",
    { repositoryPath: daemon.repo, label: "graduation fixture pool" });
  await api(daemon, "/api/worktrees/manual/return", { leaseId: lease.leaseId });
  // An orphaned task checkout holding a note no commit has, settled past the ten-minute guard.
  const orphan = join(daemon.home, "worktrees", "task-gone");
  mkdirSync(join(daemon.home, "worktrees"), { recursive: true });
  git(daemon.repo, "worktree", "add", "--detach", orphan);
  rmSync(join(git(daemon.repo, "rev-parse", "--absolute-git-dir"), "worktrees", "task-gone"), { recursive: true });
  writeFileSync(join(orphan, "notes.md"), "unfinished thoughts\n");
  const hourAgo = Date.now() / 1000 - 3600;
  utimesSync(orphan, hourAgo, hourAgo);
  const inventory = await api<WorktreeInventory>(daemon, "/api/worktrees");
  expect(inventory.repositories.length).toBeGreaterThan(0);

  await page.goto(`${daemon.baseURL}/#/settings/worktrees`);
  // The repository list means the inventory has loaded, with or without the leftover group.
  await expect(page.getByRole("heading", { name: "demo-repo", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: /^Cleanup/ }).click();
  const group = page.getByRole("region", { name: "Leftover folders" });
  await shoot(page, "04-worktrees-leftovers");
  const row = group.getByRole("listitem").filter({ hasText: "task-gone" });
  await expect(row).toContainText("Its Git registration is gone");
  await expect(row.getByRole("button", { name: "Delete task-gone…" })).toBeVisible();
  await shoot(group, "05-leftover-group");
  // Listing is all a default-on install does: the folder and its note are still on disk.
  expect(existsSync(join(orphan, "notes.md"))).toBe(true);

  await setFlag(daemon, "leftover-checkouts", false);
  await expect(group).toHaveCount(0);
  expect((await fetch(`${daemon.baseURL}/api/worktrees/leftovers`)).status).toBe(404);

  // The preserved-paths editor belongs to the repository, independent of the leftover checkouts toggle.
  await page.getByRole("tab", { name: /^Repositories/ }).click();
  await page.getByRole("tab", { name: "Repository settings" }).click();
  await page.getByRole("button", { name: "Edit kept paths" }).click();
  await expect(page.getByRole("textbox", { name: "Paths to keep, one per line" })).toBeVisible();
  await shoot(page.locator(".settings-pane"), "06-preserved-paths-hint");
});
