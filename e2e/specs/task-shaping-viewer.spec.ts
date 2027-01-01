import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * "Context this session received" as a tabbed review, with a repository-files folder shaper whose
 * files can be opened read only.
 *
 * Only this layer connects the pieces: a folder shaper reading a committed file is dropped into the
 * running daemon's shapers/, the next dispatch delivers it, the dialog opens from the card's
 * "details" link, and Open lands in the session's Files viewer. The checks:
 *
 * - the Delivered text tab shows the section exactly as sent, and Find and Copy text work on it;
 * - the Shapers tab lists the files the shaper reads, each with Open, while its definition is the
 *   one this launch ran;
 * - Open lands in Files read only, and typing there changes nothing;
 * - opening the same file from the Files list makes it editable;
 * - an edited manifest reads as changed, with the files listed and no Open;
 * - a removed worktree disables Open with its reason;
 * - the dialog clears its border, and still renders at a narrow width.
 *
 * No model tokens: the agents are the suite's fakes, and the shaper is the built-in
 * repository-files reader, which calls no program at all.
 */

const EVIDENCE = artifactsDir("task-shaping-viewer");
const RUNBOOK = "docs/runbook.txt";
const RUNBOOK_TEXT = "Runbook: restart the ledger worker before draining the queue.\nSecond line: never drain twice.\n";

async function shoot(page: Page, name: string, target?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await (target ?? page).screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/task-shaping-viewer/${name}.png`);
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

/** Commit `docs/runbook.txt`, and any other files named, to the fixture repo, so the session's checkout carries them. */
function commitRunbook(daemon: DaemonHandle, text = RUNBOOK_TEXT, files: Record<string, string> = {}): void {
  mkdirSync(join(daemon.repo, "docs"), { recursive: true });
  writeFileSync(join(daemon.repo, RUNBOOK), text);
  for (const [path, body] of Object.entries(files)) writeFileSync(join(daemon.repo, path), body);
  const git = (...args: string[]) => execFileSync("git", ["-C", daemon.repo, ...args], {
    stdio: "pipe",
    env: { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.com", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.com" },
  });
  git("add", "-A");
  git("commit", "-qm", "add the runbook");
  git("push", "-q", "origin", "main");
}

/** The repository-files options a launch reads with: the runbook alone unless a test names others. */
interface FilesOptions {
  include: Array<{ path: string; maxBytes?: number }>;
  summary?: string;
}

/** A repository-files shaper in the running daemon's shapers/, reading the files named. */
function dropFilesShaper(daemon: DaemonHandle, options: FilesOptions): string {
  const root = join(daemon.home, "shapers");
  const dir = join(root, "runbook-reader");
  mkdirSync(dir, { recursive: true });
  chmodSync(root, 0o755);
  chmodSync(dir, 0o755);
  const manifest = join(dir, "shaper.json");
  writeFileSync(manifest, JSON.stringify({
    id: "runbook-reader", label: "Runbook reader", stage: "gather", timeoutMs: 30_000,
    transport: { type: "builtin", builtin: "repository-files", options },
  }, null, 2));
  chmodSync(manifest, 0o644);
  return manifest;
}

async function showConsole(page: Page, daemon: DaemonHandle): Promise<void> {
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
  await page.reload();
  await expect(page.getByRole("button", { name: "Dispatch" })).toBeVisible();
}

async function dispatch(page: Page, daemon: DaemonHandle, intent: string, title: string): Promise<{ id: string }> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: /^Backlog details/ }).click();
  await dialog.getByPlaceholder("summarized from the task if left blank").fill(title);
  const created = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === "/api/tasks");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const response = await created;
  expect(response.ok(), `dispatching answered ${response.status()}`).toBe(true);
  await expect(dialog).toBeHidden();
  return await response.json() as { id: string };
}

/** Every user turn the fake Claude recorded under this daemon's home. */
function recordedUserTurns(daemon: DaemonHandle): string[] {
  const root = join(daemon.home, ".claude", "projects");
  if (!existsSync(root)) return [];
  const turns: string[] = [];
  for (const project of readdirSync(root)) {
    for (const file of readdirSync(join(root, project)).filter((name) => name.endsWith(".jsonl"))) {
      for (const line of readFileSync(join(root, project, file), "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
          if (record.type !== "user") continue;
          const content = record.message?.content;
          turns.push(typeof content === "string" ? content : JSON.stringify(content));
        } catch {
          // A line still being written; the next poll reads it whole.
        }
      }
    }
  }
  return turns;
}

function sessionRail(page: Page, title: string): Locator {
  return page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: title });
}

interface Launched {
  detail: Locator;
  viewer: Locator;
  sentSection: string;
  sessionCwd: string;
}

/** Drop the shaper, dispatch a task, and return the session's detail and the dialog's locator. */
async function launch(
  page: Page, daemon: DaemonHandle, title: string, intent: string, runbook?: string,
  shaper: { files?: Record<string, string>; options?: FilesOptions } = {},
): Promise<Launched> {
  commitRunbook(daemon, runbook, shaper.files);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
  await showConsole(page, daemon);
  dropFilesShaper(daemon, shaper.options ?? { include: [{ path: RUNBOOK }] });
  const found = await api<{ discovered: Array<{ id: string; state: string }> }>(daemon, "/api/shaping");
  expect(found.discovered.find((entry) => entry.id === "runbook-reader")?.state).toBe("ok");

  const task = await dispatch(page, daemon, intent, title);
  const turnOne = () => recordedUserTurns(daemon).find((turn) => turn.includes(intent)) ?? "";
  await expect.poll(turnOne, { timeout: 60_000 }).toMatch(/## Task context[\s\S]*Runbook: /);
  const sentSection = turnOne().slice(turnOne().indexOf("## Task context"));

  await sessionRail(page, title).click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByRole("button", { name: "details", exact: true })).toBeVisible({ timeout: 30_000 });
  const session = (await api<Array<{ id: string; cwd: string; task?: { id: string } | null }>>(daemon, "/api/sessions"))
    .find((entry) => entry.task?.id === task.id);
  expect(session?.cwd, "the session's checkout").toBeTruthy();
  return {
    detail,
    viewer: page.getByRole("dialog", { name: "Context this session received" }),
    sentSection,
    sessionCwd: session!.cwd,
  };
}

async function openDialog(detail: Locator, viewer: Locator): Promise<void> {
  await detail.getByRole("button", { name: "details", exact: true }).click();
  await expect(viewer).toBeVisible();
}

test("the delivered text is shown exactly as sent, with find and Copy text", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  await dashboard.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: daemon.baseURL });
  const { detail, viewer, sentSection } = await launch(dashboard, daemon, "Drain the ledger queue", "Drain the ledger queue safely.");
  await openDialog(detail, viewer);

  // The tabs, with the delivered text first and no Skills tab for a launch that routed none.
  const tabs = viewer.getByRole("tablist", { name: "Context sections" });
  await expect(tabs.getByRole("tab")).toHaveText(["Delivered text", "Shapers"]);
  await expect(tabs.getByRole("tab", { name: "Delivered text" })).toHaveAttribute("aria-selected", "true");
  // Opening the dialog moves no focus into it: not onto a tab, and not into find.
  await expect(viewer.locator(":focus")).toHaveCount(0);
  const text = viewer.getByRole("region", { name: "Delivered text" });
  expect((await text.innerText()).trim()).toBe(sentSection.trim());
  await expectContentClearsBorder(viewer);
  await shoot(dashboard, "delivered-tab", viewer);

  // Find marks every match and leaves the text alone.
  await viewer.getByRole("button", { name: "Find", exact: true }).click();
  const search = viewer.getByRole("searchbox", { name: "Find in delivered text" });
  await expect(search).toBeFocused();
  await search.fill("ledger");
  const marks = text.locator("mark.find-hit");
  await expect(marks.first()).toBeVisible();
  const count = await marks.count();
  expect(count).toBeGreaterThan(0);
  await expect(viewer.getByRole("status").filter({ hasText: new RegExp(`^1 / ${count}$`) })).toBeVisible();
  expect((await text.innerText()).trim(), "find never changes the text").toBe(sentSection.trim());
  await search.press("Enter");
  if (count > 1) await expect(viewer.getByRole("status").filter({ hasText: new RegExp(`^2 / ${count}$`) })).toBeVisible();
  await search.fill("no such words anywhere");
  await expect(viewer.getByRole("status").filter({ hasText: "No results" })).toBeVisible();
  await shoot(dashboard, "delivered-find");
  // Escape closes find first, and the dialog on the next press.
  await search.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(viewer).toBeVisible();

  // Copy text puts the stored string on the clipboard, exactly.
  await viewer.getByRole("button", { name: "Copy text" }).click();
  await expect(viewer.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await dashboard.evaluate(() => navigator.clipboard.readText())).toBe(sentSection);
  await dashboard.keyboard.press("Escape");
  await expect(viewer).toBeHidden();

  // Find left open on the Delivered text tab does not swallow Escape on another tab.
  await openDialog(detail, viewer);
  await viewer.getByRole("button", { name: "Find", exact: true }).click();
  await expect(viewer.getByRole("searchbox", { name: "Find in delivered text" })).toBeVisible();
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await dashboard.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
  // And coming back to the Delivered text tab finds find closed.
  await openDialog(detail, viewer);
  await viewer.getByRole("button", { name: "Find", exact: true }).click();
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await viewer.getByRole("tab", { name: "Delivered text" }).click();
  await expect(viewer.getByRole("searchbox", { name: "Find in delivered text" })).toHaveCount(0);
});

test("find scrolls to the first match of a new query, even when its place in the match count is the same", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  // Long enough that the delivered text scrolls: "alpha" near the top, "omega" far down.
  const lines = Array.from({ length: 90 }, (_, n) => n === 1 ? "Runbook: alpha step" : n === 88 ? "Runbook: omega step" : `Runbook: filler line ${n}`);
  const { detail, viewer } = await launch(dashboard, daemon, "Find across a long text", "Find across a long delivered text.", `${lines.join("\n")}\n`);
  await openDialog(detail, viewer);
  const text = viewer.getByRole("region", { name: "Delivered text" });
  await viewer.getByRole("button", { name: "Find", exact: true }).click();
  const search = viewer.getByRole("searchbox", { name: "Find in delivered text" });
  // Both queries have exactly one match, so both matches are the first of their query.
  const inView = async (mark: Locator): Promise<boolean> => {
    const box = await mark.boundingBox();
    const area = await text.boundingBox();
    return box !== null && area !== null && box.y >= area.y - 1 && box.y + box.height <= area.y + area.height + 1;
  };
  await search.fill("alpha");
  await expect(text.locator("mark.find-hit.is-current")).toHaveText("alpha");
  await expect.poll(() => inView(text.locator("mark.find-hit.is-current"))).toBe(true);
  await search.fill("omega");
  await expect(text.locator("mark.find-hit.is-current")).toHaveText("omega");
  await expect.poll(() => inView(text.locator("mark.find-hit.is-current"))).toBe(true);
});

test("an Open still checking its definition when the dialog is closed opens nothing", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { detail, viewer } = await launch(dashboard, daemon, "Close before the check ends", "Close the dialog before the check ends.");
  await openDialog(detail, viewer);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  const open = viewer.getByRole("button", { name: `Open ${RUNBOOK}` });
  await expect(open).toBeEnabled();

  // The config read made at the click is held until the dialog is gone.
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  let reads = 0;
  await dashboard.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    reads += 1;
    await held;
    return route.continue();
  });
  await open.click();
  await expect.poll(() => reads).toBeGreaterThan(0);
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toBeHidden();
  // The check comes back with a match once released; wait for that response itself rather than for
  // a fixed time, so the assertion below runs after the page has had the answer to act on.
  const answered = dashboard.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/shaping" && response.request().method() === "GET");
  answer();
  expect((await answered).ok()).toBe(true);
  // Two frames after the response: its handler has run, and would have opened the file by now.
  await dashboard.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  // Nothing opens: no Files tab, no file.
  await expect(detail.getByRole("tab", { name: /Conversation/ })).toHaveAttribute("aria-selected", "true");
  await expect(detail.locator(".file-save-state")).toHaveCount(0);
});

test("when the shaper definitions cannot be read at all, the Shapers tab says so and offers no Open", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { detail, viewer } = await launch(dashboard, daemon, "Definitions unreadable", "Open the review with no shaper definitions.");
  await dashboard.route("**/api/shaping", (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 500, json: { error: "unavailable" } }) : route.continue());
  await openDialog(detail, viewer);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await expect(viewer.getByRole("note").filter({ hasText: "could not read the current shaper definitions" })).toBeVisible();
  await expect(viewer.getByRole("listitem", { name: "Runbook reader: Answered" })).toBeVisible();
  await expect(viewer.getByRole("button", { name: /^Open / })).toHaveCount(0);
  await expectContentClearsBorder(viewer);
  await shoot(dashboard, "definitions-unreadable", viewer);
});

test("a failed Copy text says so and never claims it copied", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { detail, viewer } = await launch(dashboard, daemon, "Copy that fails", "Copy the delivered text, but the clipboard refuses.");
  await openDialog(detail, viewer);
  // The browser refuses the clipboard write, and its synchronous fallback refuses too.
  await dashboard.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("blocked"));
    document.execCommand = () => false;
  });
  await viewer.getByRole("button", { name: "Copy text" }).click();
  await expect(viewer.getByRole("alert")).toContainText("The browser refused the clipboard copy");
  await expect(viewer.getByRole("button", { name: "Copied" })).toHaveCount(0);
  await expect(viewer.getByRole("button", { name: "Copy text" })).toBeVisible();
  await shoot(dashboard, "copy-failed", viewer);
});

test("Open shows a file the shaper reads in Files, read only, until it is opened another way", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { detail, viewer } = await launch(dashboard, daemon, "Read the runbook", "Read the runbook before draining.");
  await openDialog(detail, viewer);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  const shaper = viewer.getByRole("listitem", { name: "Runbook reader: Answered" });
  const reads = shaper.getByRole("group", { name: "Files Runbook reader reads" });
  await expect(reads).toContainText(RUNBOOK);
  await expectContentClearsBorder(viewer);
  await shoot(dashboard, "shapers-files", viewer);

  await reads.getByRole("button", { name: `Open ${RUNBOOK}` }).click();
  // The dialog steps aside and the file is in Files, read only: the header says so and the editor
  // takes no edits.
  await expect(viewer).toBeHidden();
  await expect(detail.getByRole("tab", { name: /Files/ })).toHaveAttribute("aria-selected", "true");
  const status = detail.locator(".file-save-state");
  await expect(status).toHaveText("Read only");
  const editor = detail.locator(".file-content .cm-content");
  await expect(editor).toBeVisible();
  await expect(editor).toHaveAttribute("contenteditable", "false");
  await editor.click({ force: true });
  // Text inserted at the caret, not key presses: the Files tab owns single letters as shortcuts
  // when nothing editable has focus, and typing them would leave the tab instead.
  await dashboard.keyboard.insertText("XYZ-QQQ-789");
  await expect(editor).not.toContainText("XYZ-QQQ-789");
  await expect(editor).toContainText("Runbook: restart the ledger worker");
  await expect(status).toHaveText("Read only");
  // Nothing to save, so the file's row carries no unsaved dot.
  await expect(detail.getByRole("option", { name: RUNBOOK }).locator(".file-row-mark")).toHaveCount(0);
  await shoot(dashboard, "files-read-only", detail);

  // The same file from the Files list is a normal open: editable again.
  await detail.getByRole("listbox", { name: "Session files" }).getByRole("option", { name: RUNBOOK }).click();
  await expect(status).toHaveText("Saved");
  await expect(detail.locator(".file-content .cm-content")).toHaveAttribute("contenteditable", "true");
  // The control for the typing check above: the same insertion lands once the file is editable.
  await editor.click();
  await dashboard.keyboard.insertText("EDITABLE-AGAIN ");
  await expect(editor).toContainText("EDITABLE-AGAIN");
  await shoot(dashboard, "files-editable-again", detail);
});

test("an edited manifest reads as changed: the files are listed without Open", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { detail, viewer } = await launch(dashboard, daemon, "Check the edited manifest", "Check the edited manifest flow.");
  await openDialog(detail, viewer);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await expect(viewer.getByRole("button", { name: `Open ${RUNBOOK}` })).toBeVisible();
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toBeHidden();

  // The folder now holds another manifest for the id this launch ran.
  dropFilesShaper(daemon, { include: [{ path: RUNBOOK }, { path: "README.md" }] });
  await openDialog(detail, viewer);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  const reads = viewer.getByRole("group", { name: "Files Runbook reader reads" });
  await expect(reads).toContainText("This shaper changed since this launch. It reads these files now.");
  await expect(reads).toContainText(RUNBOOK);
  await expect(reads).toContainText("README.md");
  await expect(viewer.getByRole("button", { name: /^Open / })).toHaveCount(0);
  await shoot(dashboard, "shapers-changed", viewer);

  // And with the shaper gone altogether there is nothing to confirm and nothing to list.
  rmSync(join(daemon.home, "shapers", "runbook-reader"), { recursive: true, force: true });
  await viewer.getByRole("button", { name: "Close" }).click();
  await openDialog(detail, viewer);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await expect(viewer.getByRole("listitem", { name: "Runbook reader: Answered" })).toBeVisible();
  await expect(viewer.getByRole("group", { name: "Files Runbook reader reads" })).toHaveCount(0);
  await expect(viewer.getByRole("button", { name: /^Open / })).toHaveCount(0);
});

test("a definition edited while the dialog stays open opens nothing, and the list says it changed", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { detail, viewer } = await launch(dashboard, daemon, "Edit under an open dialog", "Edit the manifest under an open dialog.");
  await openDialog(detail, viewer);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  const open = viewer.getByRole("button", { name: `Open ${RUNBOOK}` });
  await expect(open).toBeEnabled();

  // The manifest changes while the dialog is still showing the match it read on opening.
  dropFilesShaper(daemon, { include: [{ path: RUNBOOK }, { path: "README.md" }] });
  await open.click();
  const reads = viewer.getByRole("group", { name: "Files Runbook reader reads" });
  await expect(reads).toContainText("This shaper changed since this launch. It reads these files now.");
  await expect(viewer.getByRole("button", { name: /^Open / })).toHaveCount(0);
  // Nothing opened: the dialog is still up and the session is still on its conversation.
  await expect(viewer).toBeVisible();
  await expect(detail.getByRole("tab", { name: /Conversation/ })).toHaveAttribute("aria-selected", "true");
  await expect(detail.locator(".file-save-state")).toHaveCount(0);
  await shoot(dashboard, "open-refused-after-edit", viewer);
});

test("when the definition cannot be read again at the click, Open opens nothing and says it cannot confirm", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { detail, viewer } = await launch(dashboard, daemon, "Lose the shaping read", "Lose the shaping read at the click.");
  await openDialog(detail, viewer);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  const open = viewer.getByRole("button", { name: `Open ${RUNBOOK}` });
  await expect(open).toBeEnabled();

  // The daemon stops answering the config read made at the click.
  await dashboard.route("**/api/shaping", (route) =>
    route.request().method() === "GET" ? route.fulfill({ status: 500, json: { error: "unavailable" } }) : route.continue());
  await open.click();
  await expect(viewer.getByText("Mission Control cannot confirm this is the definition that ran.")).toBeVisible();
  await expect(viewer.getByRole("button", { name: /^Open / })).toHaveCount(0);
  await expect(viewer).toBeVisible();
  await expect(detail.getByRole("tab", { name: /Conversation/ })).toHaveAttribute("aria-selected", "true");
  await expect(detail.locator(".file-save-state")).toHaveCount(0);
  await shoot(dashboard, "open-unconfirmed", viewer);
});

test("a removed worktree disables Open with its reason", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { detail, viewer, sessionCwd } = await launch(dashboard, daemon, "Lose the worktree", "Lose the worktree mid-review.");
  rmSync(sessionCwd, { recursive: true, force: true });
  await openDialog(detail, viewer);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  const open = viewer.getByRole("button", { name: `Open ${RUNBOOK}` });
  await expect(open).toBeDisabled({ timeout: 15_000 });
  await expect(viewer.getByText("This session's worktree is gone.", { exact: true })).toBeVisible();
  await expectContentClearsBorder(viewer);
  await shoot(dashboard, "shapers-worktree-gone", viewer);
});

test("the dialog and its tabs render at a narrow width, and the arrow keys move between tabs", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const { detail, viewer } = await launch(dashboard, daemon, "Review on a narrow screen", "Review on a narrow screen please.");
  // Opened at the usual width, then narrowed under it: the dialog has to follow the window.
  await openDialog(detail, viewer);
  await dashboard.setViewportSize({ width: 360, height: 760 });
  const tabs = viewer.getByRole("tablist", { name: "Context sections" });
  await expect(tabs).toBeVisible();
  const box = await viewer.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(360 + 1);
  await expectContentClearsBorder(viewer);
  await shoot(dashboard, "narrow-delivered", viewer);

  const delivered = tabs.getByRole("tab", { name: "Delivered text" });
  await delivered.focus();
  await dashboard.keyboard.press("ArrowRight");
  const shapers = tabs.getByRole("tab", { name: "Shapers" });
  await expect(shapers).toHaveAttribute("aria-selected", "true");
  await expect(shapers).toBeFocused();
  await expect(viewer.getByRole("tabpanel")).toHaveAccessibleName("Shapers");
  await expectContentClearsBorder(viewer);
  await shoot(dashboard, "narrow-shapers", viewer);
  await dashboard.keyboard.press("Home");
  await expect(delivered).toHaveAttribute("aria-selected", "true");
  await dashboard.keyboard.press("End");
  await expect(shapers).toHaveAttribute("aria-selected", "true");
});

/** The Task context card on the session's first turn, opened. */
async function openTurnCard(detail: Locator): Promise<Locator> {
  const card = detail.locator('.transcript-log article[aria-label="you"]').getByRole("group", { name: "Task context" });
  await expect(card.locator("summary")).toContainText("Task context", { timeout: 30_000 });
  await card.locator("summary").click();
  await expect(card.getByRole("region", { name: "Task context as delivered" })).toBeVisible();
  return card;
}

/** An AGENTS.md longer than the 4 KiB a gatherer's summary is cut to. */
const LONG_AGENTS = Array.from({ length: 120 }, (_, n) => `- Agent rule ${n}: keep the ledger worker drained before a deploy.`).join("\n") + "\n";

test("a summary cut for the selectors is not reported as a cut of what the session received", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  expect(Buffer.byteLength(LONG_AGENTS), "the summary file is longer than its 4 KiB cap").toBeGreaterThan(4096);
  const { detail, viewer, sentSection } = await launch(dashboard, daemon, "Summarise a long AGENTS.md", "Summarise a long AGENTS.md for the selectors.", undefined, {
    files: { "AGENTS.md": LONG_AGENTS },
    options: { include: [{ path: RUNBOOK }], summary: "AGENTS.md" },
  });
  // The runbook reached the session whole, and the summary never reached it at all.
  expect(sentSection).toContain(RUNBOOK_TEXT.trim());
  expect(sentSection).not.toContain("bytes omitted");
  expect(sentSection).not.toContain("Agent rule");

  const card = await openTurnCard(detail);
  await expect(card.locator("summary")).not.toContainText("truncated");
  await expect(card.getByRole("note").filter({ hasText: "Cut to fit" })).toHaveCount(0);
  await shoot(dashboard, "summary-cut-card", detail);

  await openDialog(detail, viewer);
  await expect(viewer.getByRole("note").filter({ hasText: "Truncated" })).toHaveCount(0);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  const row = viewer.getByRole("list", { name: "Shapers" }).getByRole("listitem").filter({ hasText: "Runbook reader" });
  await expect(row).not.toContainText("truncated");
  // What was cut is still said, in the shaper's own row: the copy later stages read, not the session's.
  await expect(row).toContainText('Cut the summary "AGENTS.md" at its 4096-byte cap for the selectors and routers; a summary is not added to turn one.');
  await expectContentClearsBorder(viewer);
  await shoot(dashboard, "summary-cut-shapers", viewer);
});

test("an entry cut at its byte cap still says the context was cut to fit", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const runbook = Array.from({ length: 12 }, (_, n) => `Runbook: step ${n}`).join("\n") + "\n";
  const { detail, viewer, sentSection } = await launch(dashboard, daemon, "Cut the runbook", "Cut the runbook at its cap.", runbook, {
    options: { include: [{ path: RUNBOOK, maxBytes: 64 }] },
  });
  expect(sentSection).toContain("Runbook: step 0");
  expect(sentSection).not.toContain("Runbook: step 11");

  const card = await openTurnCard(detail);
  await expect(card.locator("summary")).toContainText("truncated");
  await expect(card.getByRole("note").filter({ hasText: "Cut to fit" })).toBeVisible();
  await shoot(dashboard, "entry-cut-card", detail);

  await openDialog(detail, viewer);
  await expect(viewer.getByRole("note").filter({ hasText: "Truncated" })).toBeVisible();
  await shoot(dashboard, "entry-cut-review", viewer);
});
