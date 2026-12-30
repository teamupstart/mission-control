import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { openShaperDetails } from "../fixtures/shaping-details.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";
import { startFakeOAuthServer, type FakeOAuthServer } from "../../test/fixtures/fake-oauth-server.mjs";

/**
 * Settings > Task shaping opens on "Is task shaping working?": a checklist whose checks follow
 * what the daemon holds, each with its fix beside it. Run all dry-runs every switched-on shaper,
 * a folder shaper bound to its manifest included, and the last shaped launch opens its session.
 *
 * No model tokens: the agents are the suite's fakes, every shaper runs
 * `e2e/fixtures/fake-shaper.mjs`, and the sign-in is against the fake OAuth server.
 */

const SHAPER = fileURLToPath(new URL("../fixtures/fake-shaper.mjs", import.meta.url));
const EVIDENCE = artifactsDir("task-shaping-verify");

async function shoot(page: Page, name: string, target?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await (target ?? page).screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/task-shaping-verify/${name}.png`);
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

const flag = (daemon: DaemonHandle, id: string, enabled: boolean) => api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");

/** A registered `command` shaper running the fake in `mode`, switched on. */
async function registerShaper(daemon: DaemonHandle, id: string, label: string, mode: string): Promise<void> {
  await api(daemon, "/api/shaping", { kind: "settings", limits: { deadlineMs: 60_000 } }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: { id, label, stage: "select", timeoutMs: 30_000, transport: { type: "command", command: process.execPath, args: [SHAPER, mode] } },
  }, "PUT");
  await api(daemon, "/api/shaping", { kind: "enable", id, enabled: true }, "PUT");
}

/** A folder shaper in the running daemon's `shapers/`, answering in `mode`. It runs once found. */
function dropShaperFolder(daemon: DaemonHandle, id: string, label: string, mode: string): void {
  const root = join(daemon.home, "shapers");
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  chmodSync(root, 0o755);
  chmodSync(dir, 0o755);
  const manifest = join(dir, "shaper.json");
  writeFileSync(manifest, JSON.stringify({ id, label, stage: "select", timeoutMs: 30_000, transport: { type: "command", command: process.execPath, args: [SHAPER, mode] } }, null, 2));
  chmodSync(manifest, 0o644);
}

const panel = (page: Page): Locator => page.getByRole("region", { name: "Task shaping" });
const checklist = (page: Page): Locator => panel(page).getByRole("group", { name: "Is task shaping working?", exact: true });
/** The verdict, announced as the checklist's one live status. */
const verdict = (page: Page): Locator => checklist(page).getByRole("status");
/** Each check is a list item named for what it checks. */
const CHECK_NAMES = {
  flags: "Feature flags", found: "Shapers found", "switched-on": "Switched on", "signed-in": "Signed in",
  environment: "Environment variables", "dry-run": "Dry run", "last-launch": "Last shaped launch",
} as const;
const check = (page: Page, id: keyof typeof CHECK_NAMES): Locator =>
  checklist(page).getByRole("list", { name: "Checks" }).getByRole("listitem", { name: CHECK_NAMES[id], exact: true });
/** The lines under a check, such as each shaper's dry run. */
const checkLines = (page: Page, id: keyof typeof CHECK_NAMES): Locator => check(page, id).getByRole("listitem");

test("with nothing set up, the checklist says so and its Import opens the import dialog", async ({ dashboard: page, daemon }) => {
  await flag(daemon, "task-shaping", true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(panel(page).getByRole("heading", { name: "Is task shaping working?" })).toBeVisible();
  await expect(verdict(page)).toHaveText("Nothing is set up yet.");
  await expect(checklist(page).getByRole("img", { name: "1 of 7 checks pass" })).toBeVisible();
  await expect(check(page, "found")).toContainText("No shapers found");
  await expect(check(page, "found")).toContainText(`put a shaper's folder in ${join(daemon.home, "shapers")}`);
  await expect(check(page, "dry-run")).toContainText("Nothing to dry-run");
  await expect(check(page, "last-launch")).toContainText("No shaped launch yet");
  // The checklist opens on top of the panel, before the list and its own Import.
  const question = await checklist(page).boundingBox();
  const list = await panel(page).getByRole("heading", { name: "Shapers", exact: true }).boundingBox();
  expect(question!.y).toBeLessThan(list!.y);
  await shoot(page, "1-nothing-set-up", checklist(page));

  await check(page, "found").getByRole("button", { name: "Import a manifest…" }).click();
  await expect(page.getByRole("dialog", { name: "Import a shaper" })).toBeVisible();
});

test("with no shaper switched on, the check switches one on from beside it, in every window", async ({ dashboard: page, context, daemon }) => {
  await flag(daemon, "task-shaping", true);
  await registerShaper(daemon, "acme-guidance", "Acme guidance", "ok");
  await api(daemon, "/api/shaping", { kind: "enable", id: "acme-guidance", enabled: false }, "PUT");
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(verdict(page)).toHaveText("No shaper is switched on.");
  await expect(check(page, "switched-on")).toContainText("0 of 1 switched on");
  await shoot(page, "0-nothing-switched-on", checklist(page));

  await check(page, "switched-on").getByRole("button", { name: "Switch on Acme guidance" }).click();
  // The same write as the row's own switch: the row, the daemon and the other window all follow.
  await expect(panel(page).getByRole("button", { name: "Acme guidance: on" })).toBeVisible();
  await expect(panel(peer).getByRole("button", { name: "Acme guidance: on" })).toBeVisible();
  await expect.poll(async () => (await api<{ config: { overrides: Record<string, boolean> } }>(daemon, "/api/shaping")).config.overrides["acme-guidance"]).toBe(true);
  await expect(check(page, "switched-on")).toContainText("1 of 1 switched on");
  await expect(check(page, "switched-on").getByRole("button", { name: "Switch on Acme guidance" })).toHaveCount(0);
  await expect(verdict(page)).not.toHaveText("No shaper is switched on.");
});

test("Run all dry-runs a registered and a folder shaper, then refuses a folder manifest that changed on disk", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await flag(daemon, "task-shaping", true);
  await registerShaper(daemon, "acme-guidance", "Acme guidance", "ok");
  dropShaperFolder(daemon, "folder-notes", "Folder notes", "degraded");
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);

  await expect(check(page, "found")).toContainText("2 shapers found");
  await expect(check(page, "switched-on")).toContainText("2 of 2 switched on");
  await expect(check(page, "dry-run")).toContainText("Not dry-run in this window yet");
  await expect(check(page, "dry-run")).toContainText("Run all runs each switched-on shaper alone against one repository");
  // The repository is the daemon's own checkout, as Dispatch would list it.
  const repository = check(page, "dry-run").getByRole("combobox", { name: "Repository for Run all" });
  await repository.fill(daemon.repo);
  await page.keyboard.press("Escape");
  const tests: Array<{ id: string; manifest?: string; expect?: string }> = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/shaping/test") tests.push(request.postDataJSON());
  });
  await check(page, "dry-run").getByRole("button", { name: "Run all" }).click();
  const lines = checkLines(page, "dry-run");
  await expect(lines.filter({ hasText: "Acme guidance" })).toContainText(/Acme guidance: Answered, 2 entries, [\d,]+ ms\./, { timeout: 30_000 });
  await expect(lines.filter({ hasText: "Folder notes" })).toContainText(/Folder notes: Reported degraded, [\d,]+ ms\./, { timeout: 30_000 });
  await expect(check(page, "dry-run")).toContainText("Dry run results");
  // One request per shaper, one after another: the registered one bound to its revision, the
  // folder's to its manifest's hash.
  const discovered = (await api<{ discovered: Array<{ id: string; sha256: string }> }>(daemon, "/api/shaping")).discovered;
  expect(tests.map((request) => request.id)).toEqual(["acme-guidance", "folder-notes"]);
  expect(tests[0]!.expect).toMatch(/.+/);
  expect(tests[1]!.manifest).toBe(discovered.find((entry) => entry.id === "folder-notes")!.sha256);
  await shoot(page, "2-run-all-results", checklist(page));

  // The folder's manifest is replaced on disk after Run all read it and before its run reaches
  // the daemon: the daemon refuses that run, the row says why, and the run carries on.
  await page.route("**/api/shaping/test", async (route) => {
    if ((route.request().postDataJSON() as { id: string }).id === "folder-notes") dropShaperFolder(daemon, "folder-notes", "Folder notes", "ok");
    await route.continue();
  });
  await check(page, "dry-run").getByRole("button", { name: "Run all" }).click();
  await expect(lines.filter({ hasText: "Folder notes" })).toContainText(
    /Folder notes: not run\. "folder-notes" changed in the shapers folder since it was shown here, so it was not run\./, { timeout: 30_000 });
  await expect(lines.filter({ hasText: "Acme guidance" })).toContainText("Acme guidance: Answered");
  await expect(check(page, "dry-run")).toHaveClass(/is-warn/);
  await shoot(page, "3-run-all-manifest-changed", checklist(page));

  // The results are the window's: a trip to another category and back keeps them.
  await page.getByRole("tablist", { name: "Settings categories" }).getByRole("tab", { name: /Feature flags/ }).click();
  await page.getByRole("tablist", { name: "Settings categories" }).getByRole("tab", { name: /Task shaping/ }).click();
  await expect(lines.filter({ hasText: "Acme guidance" })).toContainText("Acme guidance: Answered");
});

test("a Run all that cannot read the shapers says so and runs nothing, and the next one runs", async ({ dashboard: page, daemon }) => {
  await flag(daemon, "task-shaping", true);
  await registerShaper(daemon, "acme-guidance", "Acme guidance", "ok");
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const repository = check(page, "dry-run").getByRole("combobox", { name: "Repository for Run all" });
  await repository.fill(daemon.repo);
  await page.keyboard.press("Escape");
  const tests: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/shaping/test") tests.push(request.url());
  });
  // The daemon's shaper list cannot be read while Run all starts.
  await page.route("**/api/shaping", (route) => route.request().method() === "GET"
    ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) })
    : route.fallback());
  await check(page, "dry-run").getByRole("button", { name: "Run all" }).click();
  await expect(check(page, "dry-run")).toContainText("Run all could not start");
  await expect(check(page, "dry-run")).toContainText("The shapers could not be read from Mission Control, so nothing was run. Try Run all again.");
  await expect(check(page, "dry-run")).toHaveClass(/is-warn/);
  expect(tests).toEqual([]);
  await shoot(page, "2b-run-all-unread", checklist(page));

  await page.unroute("**/api/shaping");
  await check(page, "dry-run").getByRole("button", { name: "Run all" }).click();
  const line = checkLines(page, "dry-run").filter({ hasText: "Acme guidance" });
  await expect(line).toContainText("Acme guidance: Answered", { timeout: 30_000 });
  await expect(check(page, "dry-run")).not.toContainText("Run all could not start");
  await expect(verdict(page)).toHaveText("Task shaping is working.");

  // Another repository is picked: the answer was for the first, so it no longer counts.
  await repository.fill("/tmp/another-repository");
  await page.keyboard.press("Escape");
  await expect(line).toHaveText("Acme guidance: last run against another repository. Run all again for this one.");
  await expect(verdict(page)).toHaveText("Set up. Run all to check that each shaper answers.");
  // Back to the repository it ran against: the answer counts again.
  await repository.fill(daemon.repo);
  await page.keyboard.press("Escape");
  await expect(line).toContainText("Acme guidance: Answered");
  await expect(verdict(page)).toHaveText("Task shaping is working.");
});

test("a named variable reads as being checked until the daemon reports it, then as not set", async ({ dashboard: page, daemon }) => {
  await flag(daemon, "task-shaping", true);
  await api(daemon, "/api/shaping", { kind: "upsert", shaper: {
    id: "env-notes", label: "Env notes", stage: "select", timeoutMs: 30_000,
    transport: { type: "command", command: process.execPath, args: [SHAPER, "ok"], env: ["MC_E2E_NEVER_SET_TOKEN"] },
  } }, "PUT");
  await api(daemon, "/api/shaping", { kind: "enable", id: "env-notes", enabled: true }, "PUT");
  // The panel's read of which variables are set is held, so nothing has been reported yet.
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route("**/api/shaping", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await held;
    await route.fallback();
  });
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(check(page, "environment")).toContainText("Checking environment variables…");
  await expect(check(page, "environment")).toContainText("Env notes: MC_E2E_NEVER_SET_TOKEN not reported yet.");
  await expect(check(page, "environment")).not.toContainText("Environment variables set");
  release();
  await expect(check(page, "environment")).toContainText("Environment variables not set");
  await expect(check(page, "environment")).toContainText("Env notes: MC_E2E_NEVER_SET_TOKEN not set.");
  await expect(check(page, "environment")).toHaveClass(/is-warn/);
  await page.unroute("**/api/shaping");
});

test("a folder shaper replaced on disk after it answered no longer counts once the folder is read again", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await flag(daemon, "task-shaping", true);
  dropShaperFolder(daemon, "it-notes", "IT notes", "ok");
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const repository = check(page, "dry-run").getByRole("combobox", { name: "Repository for Run all" });
  // The repo list supplies the default. Filling while it arrives can append a second copy.
  await expect(repository).toHaveValue(daemon.repo);
  await check(page, "dry-run").getByRole("button", { name: "Run all" }).click();
  const line = checkLines(page, "dry-run").filter({ hasText: "IT notes" });
  // It answered, and once the folder is read after the run it counts.
  await expect(line).toContainText(/IT notes: Answered, 2 entries, [\d,]+ ms\./, { timeout: 30_000 });
  await expect(verdict(page)).toHaveText("Task shaping is working.");

  // IT replaces the manifest on disk, with no write in Mission Control. The window coming back to
  // the front reads the folder again, and the earlier answer is for a definition no longer there.
  dropShaperFolder(daemon, "it-notes", "IT notes", "degraded");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(line).toHaveText("IT notes: changed since it was run. Run all again.", { timeout: 15_000 });
  await expect(verdict(page)).toHaveText("Set up. Run all to check that each shaper answers.");
  await shoot(page, "3b-folder-changed-after-run", checklist(page));
});

test("a folder shaper's answer stops counting while the folder cannot be read, and counts again once it can", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await flag(daemon, "task-shaping", true);
  dropShaperFolder(daemon, "it-notes", "IT notes", "ok");
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const repository = check(page, "dry-run").getByRole("combobox", { name: "Repository for Run all" });
  await repository.fill(daemon.repo);
  await page.keyboard.press("Escape");
  await check(page, "dry-run").getByRole("button", { name: "Run all" }).click();
  const line = checkLines(page, "dry-run").filter({ hasText: "IT notes" });
  await expect(line).toContainText("IT notes: Answered", { timeout: 30_000 });
  await expect(verdict(page)).toHaveText("Task shaping is working.");

  // The next read of the folder fails: what is on disk now is unknown.
  await page.route("**/api/shaping", (route) => route.request().method() === "GET"
    ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) })
    : route.fallback());
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(line).toHaveText("IT notes: the shapers folder could not be read just now, so this answer is not counted until it is.", { timeout: 15_000 });
  await expect(verdict(page)).toHaveText("Waiting to read the shapers folder again before saying every shaper answers.");
  await shoot(page, "3c-folder-unread", checklist(page));

  // It can be read again and still holds what ran: the answer counts once more.
  await page.unroute("**/api/shaping");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(line).toContainText("IT notes: Answered", { timeout: 15_000 });
  await expect(verdict(page)).toHaveText("Task shaping is working.");
});

test("while the folder cannot be read the verdict waits, even when the last good read found no folder shaper", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await flag(daemon, "task-shaping", true);
  await registerShaper(daemon, "acme-guidance", "Acme guidance", "ok");
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const repository = check(page, "dry-run").getByRole("combobox", { name: "Repository for Run all" });
  await repository.fill(daemon.repo);
  await page.keyboard.press("Escape");
  await check(page, "dry-run").getByRole("button", { name: "Run all" }).click();
  await expect(check(page, "dry-run")).toContainText("Acme guidance: Answered", { timeout: 30_000 });
  await expect(verdict(page)).toHaveText("Task shaping is working.");

  // IT installs a folder shaper, and the next read of the folder fails: the panel cannot know it
  // is there, so it does not say every shaper answers.
  dropShaperFolder(daemon, "it-notes", "IT notes", "ok");
  await page.route("**/api/shaping", (route) => route.request().method() === "GET"
    ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) })
    : route.fallback());
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(verdict(page)).toHaveText("Waiting to read the shapers folder again before saying every shaper answers.", { timeout: 15_000 });
  await expect(check(page, "found")).toContainText("The shapers folder could not be read just now, so a shaper IT installed since may be missing here.");

  // Read again: the new folder shaper is found, and it has not answered yet.
  await page.unroute("**/api/shaping");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(check(page, "found")).toContainText("2 shapers found", { timeout: 15_000 });
  await expect(check(page, "dry-run")).toContainText("IT notes: not run yet.");
  await expect(verdict(page)).toHaveText("Set up. Run all to check that each shaper answers.");
});

test("Run all with a registered and an IT-installed folder shaper that both answer reads as working", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await flag(daemon, "task-shaping", true);
  await registerShaper(daemon, "acme-guidance", "Acme guidance", "ok");
  dropShaperFolder(daemon, "it-notes", "IT notes", "ok");
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await expect(check(page, "found")).toContainText("2 shapers found");
  const repository = check(page, "dry-run").getByRole("combobox", { name: "Repository for Run all" });
  await repository.fill(daemon.repo);
  await page.keyboard.press("Escape");
  await check(page, "dry-run").getByRole("button", { name: "Run all" }).click();
  const lines = checkLines(page, "dry-run");
  await expect(lines.filter({ hasText: "Acme guidance" })).toContainText(/Acme guidance: Answered, 2 entries, [\d,]+ ms\./, { timeout: 30_000 });
  await expect(lines.filter({ hasText: "IT notes" })).toContainText(/IT notes: Answered, 2 entries, [\d,]+ ms\./, { timeout: 30_000 });
  await expect(check(page, "dry-run")).toContainText("Dry run results");
  await expect(check(page, "dry-run")).toHaveClass(/is-ok/);
  await expect(verdict(page)).toHaveText("Task shaping is working.");
  await page.mouse.move(0, 0);
  await shoot(page, "2a-run-all-both-answered", checklist(page));
});

test("a folder shaper's own Dry run is bound to its manifest, and a manifest changed or gone while the dialog is open is not run", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await flag(daemon, "task-shaping", true);
  dropShaperFolder(daemon, "it-notes", "IT notes", "ok");
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await openShaperDetails(page, "IT notes");
  const sent: Array<{ id: string; manifest?: string; expect?: string }> = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/shaping/test") sent.push(request.postDataJSON());
  });
  await page.getByRole("button", { name: "Dry-run IT notes" }).click();
  const dialog = page.getByRole("dialog", { name: "Dry-run IT notes" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Repository").fill(daemon.repo);
  await dialog.getByLabel("Prompt (optional)").click();
  const run = dialog.getByRole("button", { name: "Run", exact: true });

  // The run carries the hash of the manifest the row showed, never a revision, and answers.
  await run.click();
  await expect(dialog.getByRole("region", { name: "Dry-run result" })).toContainText("2 entries would be added", { timeout: 30_000 });
  const shown = (await api<{ discovered: Array<{ id: string; sha256: string }> }>(daemon, "/api/shaping")).discovered.find((entry) => entry.id === "it-notes")!.sha256;
  expect(sent).toHaveLength(1);
  expect(sent[0]!.manifest).toBe(shown);
  expect(sent[0]!.expect).toBeUndefined();

  // IT replaces the manifest while the dialog is open. Before the panel reads the folder again,
  // Run still names the manifest shown, and the daemon refuses it rather than run the new one.
  dropShaperFolder(daemon, "it-notes", "IT notes", "degraded");
  await run.click();
  await expect(dialog.getByRole("alert").filter({ hasText: "\"it-notes\" changed in the shapers folder since it was shown here, so it was not run." }))
    .toBeVisible({ timeout: 30_000 });
  expect(sent[1]!.manifest).toBe(shown);
  await expect(dialog.getByRole("region", { name: "Dry-run result" })).toHaveCount(0);

  // Once the folder is read again the dialog says so itself, and offers no Run.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(dialog.getByRole("alert").filter({ hasText: "IT notes changed in the shapers folder since this dialog opened. Close it and dry-run it again from its row." }))
    .toBeVisible({ timeout: 15_000 });
  await expect(run).toBeDisabled();

  // The folder goes altogether: the dialog says it can no longer be read.
  rmSync(join(daemon.home, "shapers", "it-notes"), { recursive: true, force: true });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(dialog.getByRole("alert").filter({ hasText: "IT notes is no longer readable in the shapers folder, so it cannot be dry-run." }))
    .toBeVisible({ timeout: 15_000 });
  await expect(run).toBeDisabled();
  expect(sent).toHaveLength(2);
  await shoot(page, "9-folder-dry-run-gone", dialog);
});

let fake: FakeOAuthServer;
test.beforeEach(async () => { fake = await startFakeOAuthServer(); });
test.afterEach(async () => { await fake.close(); });

test("a switched-on shaper that signs in is not being called until it is signed in from the checklist", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await flag(daemon, "task-shaping", true);
  await flag(daemon, "shaper-sign-in", false);
  await api(daemon, "/api/shaping", { kind: "upsert", shaper: {
    id: "signed-guidance", label: "Signed guidance", stage: "select",
    transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: fake.resourceUrl, headers: {}, auth: { type: "oauth", scope: "mcp:context" } } },
  } }, "PUT");
  await api(daemon, "/api/shaping", { kind: "enable", id: "signed-guidance", enabled: true }, "PUT");
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);

  // With shaper-sign-in off, the flags check says the shaper is not called and links to the flag.
  await expect(verdict(page)).toHaveText("One shaper is not being called.");
  await expect(check(page, "flags")).toContainText("Shaper sign-in is off, so the switched-on shaper that signs in is not called.");
  await check(page, "flags").getByRole("button", { name: "Open feature flags" }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/settings/feature-flags");
  await expect(page.locator('[data-anchor="feature-flags/shaper-sign-in"]')).toHaveClass(/settings-flash/);

  await flag(daemon, "shaper-sign-in", true);
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const host = new URL(fake.resourceUrl).host;
  const line = checkLines(page, "signed-in");
  await expect(check(page, "signed-in")).toContainText("0 of 1 sign-in held");
  await expect(line).toContainText(`${host}, scope mcp:context Not signed in.`);
  await expect(verdict(page)).toHaveText("One shaper is not being called.");
  // The compact line says it too, without opening Details.
  await expect(panel(page).getByRole("group", { name: "Signed guidance", exact: true }).locator(".shaping-compact-sign-in")).toHaveText("Not signed in");
  await shoot(page, "4-not-signed-in", checklist(page));

  // Sign in from the checklist: the fake server signs straight back in.
  const tab = page.waitForEvent("popup");
  await line.getByRole("button", { name: `Sign in ${host}, scope mcp:context` }).click();
  // The fake server's redirect may already have ended the tab; any other close error is a failure.
  const popup = await tab;
  if (!popup.isClosed()) await popup.close();
  await expect(line).toContainText(/Signed in.*Access token valid until/, { timeout: 30_000 });
  await expect(check(page, "signed-in")).toContainText("Signed in");
  await expect(check(page, "signed-in")).toHaveClass(/is-ok/);
  await expect(verdict(page)).not.toHaveText("One shaper is not being called.");
  await expect(panel(page).getByRole("group", { name: "Signed guidance", exact: true }).locator(".shaping-compact-sign-in")).toHaveText("Signed in");
  await shoot(page, "5-signed-in", checklist(page));
});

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
          if (record.type === "user") turns.push(typeof record.message?.content === "string" ? record.message.content : JSON.stringify(record.message?.content));
        } catch {
          // A line still being written; the next poll reads it whole.
        }
      }
    }
  }
  return turns;
}

test("after a shaped dispatch, the last shaped launch names what it received and opens its session", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await flag(daemon, "task-shaping", true);
  await registerShaper(daemon, "acme-guidance", "Acme guidance", "ok");
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
  await page.reload();
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("Make charging idempotent.");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: /^Backlog details/ }).click();
  const title = "Verify the last launch";
  await dialog.getByPlaceholder("summarized from the task if left blank").fill(title);
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => recordedUserTurns(daemon).some((turn) => turn.includes("## Task context")), { timeout: 60_000 }).toBe(true);

  await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  const last = check(page, "last-launch");
  await expect(last).toContainText("Last shaped launch received 2 entries", { timeout: 30_000 });
  await expect(last).toContainText(`${title} in `);
  await expect(last).toContainText("ok: 2 entries from 1 shaper");
  await shoot(page, "6-last-launch", checklist(page));
  await last.getByRole("button", { name: "Open the last shaped session" }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/fleet");
  await expect(page.locator(".console-detail")).toContainText(title);
});

test("a link to one shaper opens its Details, and the checklist stacks at a narrow width", async ({ dashboard: page, daemon }) => {
  await flag(daemon, "task-shaping", true);
  await registerShaper(daemon, "acme-guidance", "Acme guidance", "ok");
  await page.goto(`${daemon.baseURL}/#/settings/task-shaping?anchor=task-shaping/acme-guidance`);
  const row = panel(page).getByRole("group", { name: "Acme guidance", exact: true });
  await expect(row.locator("details.shaping-row-details")).toHaveAttribute("open", "");
  await expect(row.getByRole("button", { name: "Dry-run Acme guidance" })).toBeVisible();
  await shoot(page, "8-compact-row-details", panel(page).locator(".shaping-list"));
  // Closed by the operator, it stays closed: the jump was taken once.
  await row.locator("summary").click();
  await expect(row.locator("details.shaping-row-details")).not.toHaveAttribute("open", "");
  await expect(row.getByRole("button", { name: "Dry-run Acme guidance" })).toBeHidden();
  // The switch stays on the compact line.
  await expect(row.getByRole("button", { name: "Acme guidance: on" })).toBeVisible();

  await page.setViewportSize({ width: 420, height: 900 });
  const dryRun = check(page, "dry-run");
  await expect(dryRun.getByRole("button", { name: "Run all" })).toBeVisible();
  // The fix drops below the check's words rather than squeezing them, and nothing overflows.
  const copy = await dryRun.locator(".shaping-check-copy").boundingBox();
  const fix = await dryRun.locator(".shaping-check-fix").boundingBox();
  expect(fix!.y).toBeGreaterThanOrEqual(copy!.y + copy!.height - 1);
  const overflow = await checklist(page).evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await shoot(page, "7-narrow", checklist(page));
});
