import { mkdirSync } from "node:fs";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { startOnHistory } from "../fixtures/achievements.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * The Achievements page, its ✦ title-bar glyph, Settings > Achievements, the glyph's Display >
 * Title bar row and the palette row, against a real daemon and the built dashboard.
 *
 * - With the `achievements` preview on, the glyph opens `#/achievements`: the level, the track,
 *   the next stop, the ladders and every offered achievement, locked with its how-to or unlocked.
 * - Completing a chat task through the public route flips First chat to unlocked without a
 *   reload, through the tracker's live hook and the `achievements` event.
 * - `#/achievements?item=<key>` scrolls to that item, which is marked as the target.
 * - Display > Title bar hides the glyph; the palette still opens the page.
 * - Settings > Achievements shows the preview note, the chime row and its Hear it button.
 * - Turned off in Settings (`achievementsEnabled`), the page shows its off state and the glyph and
 *   palette row go; with the flag off, there is no glyph, route, category or palette row.
 * - A completed ensemble a guided tour ran counts toward neither Ensemble conductor nor the
 *   Ensembles run ladder; only the real one does. With only the tour's run, both stay at zero.
 * - At level 4 the track's sixth station is Maestro, "Beyond Yegge 8", with the rail running
 *   from the first station to it, and the next stop lists its gates with the voice how-to.
 * - In each of the five skins the page renders and its item text keeps 4.5:1 contrast.
 *
 * Unlocks are seeded straight into the daemon's database in a `celebrated` batch (contract 6), so
 * they never read as a celebration; the live unlock is real. The agents are the suite's fakes.
 */

const EVIDENCE = artifactsDir("achievements-page");
const SKINS = ["default", "daylight", "paper", "blueprint", "neon-dusk", "orca-dark", "orca-light"] as const;
const CHORD = "Meta+k";

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

/**
 * Screenshot a page or one element into the gitignored evidence folder, only under
 * `MC_E2E_EVIDENCE=1`. The page scrolls inside its own pane rather than the document, so a whole
 * page is captured by growing the window to `tall` pixels for the shot and restoring it after.
 */
async function capture(target: Page | Locator, name: string, tall?: number): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  const page = "mouse" in target ? target : target.page();
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  const size = page.viewportSize();
  if (tall && size) await page.setViewportSize({ width: size.width, height: tall });
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  if (tall && size) await page.setViewportSize(size);
  console.log(`CAPTURED e2e/.artifacts/achievements-page/${name}.png`);
}

/**
 * Level 1 with progress toward Squad: First ship, Three at once and two PRs shipped tiers, seeded
 * as a backfill in a batch already celebrated, with the PRs shipped ladder at 37. Written before
 * the flag turns on, so the tracker's own backfill finds them already there.
 */
function seedUnlocks(daemon: DaemonHandle): void {
  const at = Date.now() - 3 * 86_400_000;
  withDaemonDb(daemon, (db) => {
    db.prepare(`INSERT INTO achievement_batches (id, kind, status, created_at, level_before, level_reached, merged_into)
      VALUES ('e2e-seed', 'backfill', 'celebrated', ?, 0, 1, NULL)`).run(at);
    const unlock = db.prepare("INSERT INTO achievement_unlocks (key, unlocked_at, source, batch_id) VALUES (?, ?, 'backfill', 'e2e-seed')");
    for (const key of ["first-ship", "three-at-once", "prs-shipped:1", "prs-shipped:10"]) unlock.run(key, at);
    db.prepare("INSERT INTO achievement_progress (key, value, updated_at) VALUES ('prs-shipped', 37, ?)").run(at);
    db.prepare("INSERT OR IGNORE INTO achievement_meta (key, value) VALUES ('first_enabled_at', ?)").run(String(at));
  });
}

async function setFlag(daemon: DaemonHandle, enabled: boolean): Promise<void> {
  const { config } = await api<{ config: { overrides: Record<string, boolean> } }>(
    daemon, "/api/feature-flags", { kind: "flag", id: "achievements", enabled }, "PUT",
  );
  expect(config.overrides.achievements).toBe(enabled);
}

/** Start the tracker on seeded unlocks (`startOnHistory`), and land on the fleet with the glyph drawn. */
async function enable(page: Page, daemon: DaemonHandle): Promise<void> {
  await startOnHistory(daemon, () => seedUnlocks(daemon));
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(glyph(page)).toBeVisible();
}

const topbar = (page: Page) => page.getByRole("banner");
const glyph = (page: Page) => topbar(page).getByRole("button", { name: "Achievements", exact: true });
const achievementsPage = (page: Page) => page.getByRole("main").filter({ has: page.getByRole("heading", { name: "Your track" }) });
const item = (page: Page, name: string) =>
  page.getByRole("listitem").filter({ has: page.locator(".achievement-item-name", { hasText: new RegExp(`^${name}`) }) });
/** The palette's Achievements page row, by its detail line: a flag row is also named Achievements. */
const paletteRow = (page: Page) => page.getByRole("option").filter({ hasText: "Your level, the next stop, and every achievement" });
const palette = (page: Page) => page.getByRole("dialog", { name: "Search everything" });
const paletteField = (page: Page) => page.getByRole("combobox", { name: "Search everything" });

/**
 * Start the tracker on `seed`'s history (`startOnHistory`) and open the Achievements page itself.
 *
 * The page is open to the dashboard only while the flag is on, and `startOnHistory` switches it
 * off and on again over HTTP while the dashboard is already loaded. Until the stream delivers the
 * flag back ON, the dashboard still holds it off, and a hash navigation to `#/achievements` in
 * that window is replaced by the fleet (`disabledAchievementsRoute` in `App.tsx`) - after which
 * the flag arriving only opens the welcome dialog over the fleet. The glyph is the dashboard's
 * own proof that the flag is back on, so the navigation waits for it, as `enable` does.
 */
async function openOnHistory(page: Page, daemon: DaemonHandle, seed: () => void): Promise<void> {
  await startOnHistory(daemon, seed);
  await expect(glyph(page)).toBeVisible();
  await page.goto(`${daemon.baseURL}/#/achievements`);
}

async function openPalette(page: Page, query: string): Promise<void> {
  await page.keyboard.press(CHORD);
  await expect(palette(page)).toBeVisible();
  await paletteField(page).fill(query);
}

test("the ✦ glyph opens the Career track, and a completed chat task unlocks First chat live", async ({ dashboard: page, daemon }) => {
  await enable(page, daemon);
  // A tooltip names it, and it carries a decorative icon with no level, count or dot.
  await expect(glyph(page).locator("svg[aria-hidden='true']")).toHaveCount(1);
  await expect(glyph(page)).toHaveText("");
  await glyph(page).click();
  await expect(page).toHaveURL(/#\/achievements$/);
  const main = achievementsPage(page);
  await expect(main).toBeVisible();
  await expect(glyph(page)).toHaveAttribute("aria-current", "page");

  await expect(main).toContainText(/Level 1 of 5 · 4 of \d+ earned\. Kept on this machine only\./);
  const track = main.getByRole("list", { name: "Level track" });
  await expect(track.getByRole("listitem").filter({ hasText: "Newcomer" }).first()).toBeVisible();
  await expect(track.locator("[aria-current=step]")).toContainText("Solo");
  const nextStop = main.getByRole("region", { name: "2 · Squad" });
  await expect(nextStop).toContainText("37 of 50");
  await expect(nextStop).toContainText("13 more to reach 50");
  for (const heading of ["Ladders", "First time per task kind", "Discovery", "Craft"]) {
    await expect(main.getByRole("heading", { name: heading, exact: true })).toBeVisible();
  }
  const prs = main.getByRole("region", { name: "Ladders" }).getByRole("listitem").filter({ hasText: "PRs shipped" });
  await expect(prs).toContainText("37 / 50");

  // Backfilled: what happened, and "Before" the day achievements were turned on.
  await expect(item(page, "First ship")).toContainText("A pull request from a ship task merged.");
  await expect(item(page, "First ship")).toContainText(/Before \d+ \w+/);
  // Locked: exactly how to unlock it.
  const firstChat = item(page, "First chat");
  await expect(firstChat).toContainText("How: Complete a chat task.");
  await expect(firstChat).toContainText("Locked");
  await expect(item(page, "Line by line")).toContainText("How: Send a line comment from the files viewer.");
  await capture(page, "page-default", 2000);

  // A real chat task, completed through the public route, flips First chat without a reload.
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Talk it through", intent: "Talk through the session lifecycle.", kind: "chat",
    agent: "claude", runtime: "sdk", workflowId: null,
  });
  await expect.poll(async () => {
    const session = (await api<Session[]>(daemon, "/api/sessions")).find((candidate) => candidate.task?.id === task.id);
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  await api(daemon, `/api/tasks/${task.id}/complete`, { outcome: "Done" });
  await expect(firstChat).toContainText("A chat task was completed.", { timeout: 20_000 });
  await expect(firstChat).toContainText("Just now");
  await expect(firstChat).not.toContainText("How:");
  await expect(page).toHaveURL(/#\/achievements$/);
});

/**
 * Level 4, Orchestrator, with progress toward Maestro: every gate through level 4 and Ensembles
 * run · 5, with 120 spoken messages, seeded as a celebrated backfill before the flag turns on.
 */
function seedOrchestrator(daemon: DaemonHandle): void {
  const at = Date.now() - 3 * 86_400_000;
  const keys = [
    "first-ship", "three-at-once", "prs-shipped:1", "prs-shipped:10", "prs-shipped:50", "on-the-calendar",
    "ten-at-once", "prs-shipped:100", "prs-shipped:250", "standing-orders",
    "command-deck", "your-own-resident", "workflow-author", "ensembles-run:1", "ensembles-run:5",
    "spoken-messages:10", "spoken-messages:50", "spoken-messages:100",
  ];
  withDaemonDb(daemon, (db) => {
    db.prepare(`INSERT INTO achievement_batches (id, kind, status, created_at, level_before, level_reached, merged_into)
      VALUES ('e2e-seed', 'backfill', 'celebrated', ?, 0, 4, NULL)`).run(at);
    const unlock = db.prepare("INSERT INTO achievement_unlocks (key, unlocked_at, source, batch_id) VALUES (?, ?, 'backfill', 'e2e-seed')");
    for (const key of keys) unlock.run(key, at);
    const progress = db.prepare("INSERT INTO achievement_progress (key, value, updated_at) VALUES (?, ?, ?)");
    for (const [ladder, value] of [["prs-shipped", 260], ["ensembles-run", 5], ["spoken-messages", 120]] as const) progress.run(ladder, value, at);
    db.prepare("INSERT OR IGNORE INTO achievement_meta (key, value) VALUES ('first_enabled_at', ?)").run(String(at));
  });
}

test("at level 4 the track's sixth station is Maestro, Beyond Yegge 8, and its next stop says how", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openOnHistory(page, daemon, () => seedOrchestrator(daemon));
  const main = achievementsPage(page);
  await expect(main).toContainText(/Level 4 of 5 · \d+ of \d+ earned\./);

  const track = main.getByRole("list", { name: "Level track" });
  const stations = track.locator(":scope > li");
  await expect(stations).toHaveCount(6);
  const station = (name: string) => stations.filter({ hasText: name });
  await expect(track.locator("[aria-current=step]")).toContainText("Orchestrator");
  // Level 0 sits below Yegge's levels and Maestro beyond them; neither reads as a Yegge number.
  await expect(station("Newcomer").locator(".level-yegge")).toHaveText("Below Yegge 5");
  await expect(station("Orchestrator").locator(".level-yegge")).toHaveText("Yegge 8");
  await expect(station("Maestro").locator(".level-yegge")).toHaveText("Beyond Yegge 8");
  await expect(station("Maestro")).toContainText("Conducting ensembles and residents by voice, across repositories");
  await expect(main).not.toContainText(/Yegge (level )?null/);
  const gates = main.getByRole("list", { name: "What Maestro needs" });
  await expect(gates.getByRole("listitem")).toHaveText([
    /^✓Ensembles run · 5, done$/, /^○All stations, still needed$/, /^○Spoken messages · 500120\/500, still needed$/,
    /^○Cross-repository ship, still needed$/,
  ]);

  // The rail runs from the first station's centre to the sixth's, at a wide window and a narrower one.
  const centre = async (locator: Locator) => { const box = (await locator.boundingBox())!; return box.x + box.width / 2; };
  for (const width of [1400, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const rail = (await main.locator(".level-rail").boundingBox())!;
    expect(Math.abs(rail.x - await centre(station("Newcomer").locator(".level-dot"))), `rail start at ${width}px`).toBeLessThanOrEqual(2);
    expect(Math.abs(rail.x + rail.width - await centre(station("Maestro").locator(".level-dot"))), `rail end at ${width}px`).toBeLessThanOrEqual(2);
    // Maestro's gate chips stay inside its column.
    const column = (await station("Maestro").boundingBox())!;
    const chips = (await gates.boundingBox())!;
    expect(chips.x >= column.x && chips.x + chips.width <= column.x + column.width + 0.5, `gates inside the column at ${width}px`).toBe(true);
    await capture(main.locator(".level-track").first(), `track-${width}`);
  }
  await page.setViewportSize({ width: 1400, height: 900 });

  const nextStop = main.getByRole("region", { name: "5 · Maestro" });
  await expect(nextStop).toContainText("Beyond Yegge 8: conducting ensembles and residents by voice, across repositories");
  // Voice addressing is off here, so the voice gate says to turn it on first.
  await expect(nextStop).toContainText("How: Turn on Voice addressing in Settings > Feature flags first. Then, within 15 minutes, speak to three residents");
  await expect(nextStop).toContainText("380 more to reach 500: messages you spoke that were delivered to an agent.");
  await expect(nextStop).toContainText("120 of 500");
  await expect(nextStop).toContainText("Attach two or more repositories to one task, and merge the pull request it opens in each.");
  const ladder = main.getByRole("region", { name: "Ladders" }).getByRole("listitem").filter({ hasText: "Spoken messages" });
  await expect(ladder).toContainText("120 / 250");
  await expect(item(page, "All stations")).toContainText("How: Turn on Voice addressing");
  await expect(item(page, "Cross-repository ship")).toContainText("Locked");
  await capture(page, "page-level-4-maestro-next", 2200);
});

/** Insert one row, filling every NOT NULL column without a default that `values` leaves out. */
function insertRow(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>;
  const row: Record<string, SQLInputValue> = {};
  for (const column of columns) {
    if (column.name in values) row[column.name] = values[column.name]!;
    else if (column.notnull && column.dflt_value === null) row[column.name] = /INT|REAL|NUM/i.test(column.type) ? 0 : "";
  }
  const names = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...names.map((name) => row[name]!));
}

/**
 * Completed ensemble runs in history: one a guided tour ran, whose member's task carries the
 * tour's `tour-demo` label, and, unless `tourOnly`, a real one beside it.
 */
function seedEnsembles(daemon: DaemonHandle, tourOnly = false): void {
  const at = Date.now() - 5 * 86_400_000;
  const runs: Array<readonly [string, string | null]> = [["e2e-ensemble-tour", JSON.stringify(["tour-demo"])]];
  if (!tourOnly) runs.push(["e2e-ensemble-real", null]);
  withDaemonDb(daemon, (db) => {
    for (const [id, labels] of runs) {
      insertRow(db, "tasks", {
        id: `${id}-member`, title: `${id} member`, intent: "One attempt of an ensemble.", kind: "ship", agent: "claude",
        repo_root: daemon.repo, status: "done", labels, created_at: at, updated_at: at,
      });
      insertRow(db, "ensemble_runs", { id, source_kind: "manual", source_key: id, status: "completed", created_at: at, updated_at: at, completed_at: at });
      insertRow(db, "ensemble_members", {
        id: `${id}-m`, run_id: id, role_key: "a", role_label: "A", ordinal: 0, wave: 0, task_id: `${id}-member`, status: "completed",
        created_at: at, updated_at: at,
      });
    }
  });
}

test("an ensemble a guided tour ran counts toward neither Ensemble conductor nor Ensembles run", async ({ dashboard: page, daemon }) => {
  await openOnHistory(page, daemon, () => seedEnsembles(daemon));
  const main = achievementsPage(page);
  await expect(main).toBeVisible();
  // Only the real run counts: one ensemble, not two.
  const ladder = main.getByRole("region", { name: "Ladders" }).getByRole("listitem").filter({ hasText: "Ensembles run" });
  await expect(ladder.locator(".ladder-card-value")).toContainText(/^1\s*\/ 5/);
  await expect(item(page, "Ensemble conductor")).toContainText("An ensemble run completed.");
  const view = await api<{ ladders: Record<string, number> }>(daemon, "/api/achievements");
  expect(view.ladders["ensembles-run"]).toBe(1);
});

test("an ensemble only a guided tour ran earns neither Ensemble conductor nor an Ensembles run tier", async ({ dashboard: page, daemon }) => {
  await openOnHistory(page, daemon, () => seedEnsembles(daemon, true));
  const main = achievementsPage(page);
  await expect(main).toBeVisible();
  await expect(item(page, "Ensemble conductor")).toContainText("Locked");
  await expect(item(page, "Ensemble conductor")).not.toContainText("An ensemble run completed.");
  const ladder = main.getByRole("region", { name: "Ladders" }).getByRole("listitem").filter({ hasText: "Ensembles run" });
  await expect(ladder.locator(".ladder-card-value")).toContainText(/^0\s*\/ 1/);
  const view = await api<{ ladders: Record<string, number> }>(daemon, "/api/achievements");
  expect(view.ladders["ensembles-run"] ?? 0).toBe(0);
});

test("a View link's item scrolls into view and is highlighted", async ({ dashboard: page, daemon }) => {
  await enable(page, daemon);
  await page.setViewportSize({ width: 1400, height: 700 });
  await page.goto(`${daemon.baseURL}/#/achievements?item=equipped`);
  const target = item(page, "Equipped");
  await expect(target).toBeInViewport();
  await expect(target).toHaveAttribute("aria-current", "true");
  await expect(target).toHaveCSS("animation-name", "achievement-glow");
  await expect(page.locator("[aria-current=true]")).toHaveCount(1);
  await capture(page, "item-target");
  // A key the catalogue does not define is dropped from the address.
  await page.goto(`${daemon.baseURL}/#/achievements?item=nothing-here`);
  await expect(page).toHaveURL(/#\/achievements$/);
});

test("reduced motion keeps a static highlight on the named item", async ({ dashboard: page, daemon }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await enable(page, daemon);
  await page.goto(`${daemon.baseURL}/#/achievements?item=first-chat`);
  const target = item(page, "First chat");
  await expect(target).toBeInViewport();
  await expect(target).toHaveCSS("animation-name", "none");
  await expect(target).not.toHaveCSS("box-shadow", "none");
});

test("hiding the glyph in Display > Title bar leaves the page a palette search away", async ({ dashboard: page, daemon }) => {
  await enable(page, daemon);
  await page.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(page, "Top bar & Line");
  const row = page.getByRole("checkbox", { name: "Achievements", exact: true });
  await row.scrollIntoViewIfNeeded();
  await expect(page.locator("label.settings-toggle").filter({ has: row })).toContainText(
    "The ✦ glyph that opens your achievements. Hiding it keeps achievements on; reach the page from the palette or a celebration.",
  );
  await capture(page.locator("label.settings-toggle").filter({ has: row }), "display-row");
  await row.uncheck();
  await expect(glyph(page)).toHaveCount(0);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(glyph(page)).toHaveCount(0);

  await openPalette(page, "achievements");
  await expect(paletteRow(page)).toBeVisible();
  await paletteRow(page).click();
  await expect(page).toHaveURL(/#\/achievements$/);
  await expect(achievementsPage(page)).toBeVisible();
});

test("on by default, Settings > Achievements shows its Show achievements switch, the chime row and Hear it", async ({ dashboard: page, daemon }) => {
  // The fixture daemon starts with Achievements switched off; the switch is drawn by the stage.
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/settings/achievements`);
  await expect(page.getByRole("tab", { name: /Achievements/ })).toHaveAttribute("aria-selected", "true");
  const panel = page.getByRole("region", { name: "Achievements" });
  await expect(panel).toContainText("Achievement data is kept on this machine and is never sent through telemetry.");
  // Copilot reads progress into its turns, so the panel no longer claims agents are never told.
  await expect(panel).not.toContainText("Agents are never told about achievements");
  // On by default, the panel draws its own off switch rather than the preview's note.
  await expect(panel).not.toContainText("Achievements is a preview.");
  const show = panel.getByRole("checkbox", { name: "Show achievements" });
  await expect(show).toBeChecked();
  await show.uncheck();
  await expect(glyph(page)).toHaveCount(0);
  await expect.poll(async () => (await api<{ config: { achievementsEnabled: boolean } }>(daemon, "/api/ui/config")).config.achievementsEnabled).toBe(false);
  await show.check();
  await expect(glyph(page)).toBeVisible();
  const chime = panel.getByRole("checkbox", { name: "Play a chime when you unlock something" });
  await expect(chime).toBeChecked();
  await expect(panel.getByRole("button", { name: "Hear it" })).toBeVisible();
  await panel.getByRole("button", { name: "Hear it" }).click();
  await chime.uncheck();
  await expect.poll(async () => (await api<{ config: { achievementsChime: boolean } }>(daemon, "/api/ui/config")).config.achievementsChime).toBe(false);
  await capture(page, "settings");

  // Where to find them: the link opens the page.
  await panel.getByRole("link", { name: "Open your track" }).click();
  await expect(page).toHaveURL(/#\/achievements$/);
});

test("the page, its Settings category and its palette row record no experience event", async ({ dashboard: page, daemon }) => {
  // Every experience record the dashboard posts, in the order it posts them.
  const records: Array<{ feature: string; action: string }> = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname !== "/api/telemetry/ingress") return;
    const body = request.postDataJSON() as { records?: Array<{ event: string; facts: { feature: string; action: string } }> };
    for (const record of body.records ?? []) if (record.event === "mission.feature.entry") records.push(record.facts);
  });
  await enable(page, daemon);
  // The fleet was recorded before this listener existed, so a Library visit proves the capture is
  // live before achievements are touched.
  await page.goto(`${daemon.baseURL}/#/library`);
  await expect.poll(() => records.some((record) => record.feature === "library" && record.action === "enter")).toBe(true);
  records.length = 0;

  await glyph(page).click();
  await expect(achievementsPage(page)).toBeVisible();
  await page.goto(`${daemon.baseURL}/#/settings/achievements`);
  await expect(page.getByRole("region", { name: "Achievements" })).toBeVisible();
  await openPalette(page, "achievements");
  await paletteRow(page).click();
  await expect(page).toHaveURL(/#\/achievements$/);

  // Leaving for the Library records its visit, which bounds what achievements caused before it.
  await page.goto(`${daemon.baseURL}/#/library`);
  await expect.poll(() => records.some((record) => record.feature === "library")).toBe(true);
  const caused = records.slice(0, records.findIndex((record) => record.feature === "library"));
  // Opening the palette is the palette's own visit; choosing the Achievements row records nothing,
  // and neither the page nor the Settings category records a visit.
  expect(caused).toEqual([{ feature: "search", action: "enter" }]);
});

test("turned off in Settings, the page shows its off state and the glyph and palette row are gone", async ({ dashboard: page, daemon }) => {
  await enable(page, daemon);
  // `PUT /api/ui/config` broadcasts no event, so the dashboard reads it on the next load.
  await api(daemon, "/api/ui/config", { achievementsEnabled: false }, "PUT");
  await page.goto(`${daemon.baseURL}/#/achievements`);
  await page.reload();
  await expect(page.getByText("Achievements are off. Progress is still tracked on this machine.")).toBeVisible();
  await expect(glyph(page)).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Level track" })).toHaveCount(0);
  await capture(page, "off-state");
  await page.getByRole("link", { name: "Open Settings › Achievements" }).click();
  await expect(page).toHaveURL(/#\/settings\/achievements$/);

  await openPalette(page, "achievements");
  await expect(page.getByRole("option").first()).toBeVisible();
  await expect(paletteRow(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("with the flag switched off there is no glyph, route, Settings category or palette row", async ({ dashboard: page, daemon }) => {
  // Achievements are on by default; this is an explicit off (the fixture daemon's seed is one too).
  await setFlag(daemon, false);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  await expect(glyph(page)).toHaveCount(0);
  await page.goto(`${daemon.baseURL}/#/achievements`);
  await expect(page).toHaveURL(/#\/fleet$/);
  await expect(page.getByRole("heading", { name: "Your track" })).toHaveCount(0);
  await page.goto(`${daemon.baseURL}/#/settings/display`);
  await expect(page.getByRole("tablist", { name: "Settings categories" })).toBeVisible();
  await expect(page.getByRole("tab", { name: /Achievements/ })).toHaveCount(0);
  await openDisplaySection(page, "Top bar & Line");
  await expect(page.getByRole("checkbox", { name: "Achievements", exact: true })).toHaveCount(0);
  await openPalette(page, "achievements");
  await expect(paletteRow(page)).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Turning it on draws them live, and off again takes them away.
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(glyph(page)).toBeVisible();
  await setFlag(daemon, false);
  await expect(glyph(page)).toHaveCount(0);
});

/** WCAG contrast of an element's text against the first opaque background behind it. */
async function textContrast(locator: Locator): Promise<number> {
  return locator.evaluate((element) => {
    const parse = (value: string): [number, number, number, number] => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!, a! / 255];
    };
    const luminance = ([r, g, b]: [number, number, number, number]): number => {
      const channel = (c: number): number => {
        const v = c / 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    // Composite the backgrounds from the page up to the element, so a translucent tint counts.
    const layers: [number, number, number, number][] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      const bg = parse(getComputedStyle(node).backgroundColor);
      if (bg[3] > 0) layers.unshift(bg);
      if (bg[3] >= 1) break;
    }
    let base: [number, number, number, number] = layers.length && layers[0]![3] >= 1 ? layers.shift()! : [255, 255, 255, 1];
    for (const [r, g, b, a] of layers) {
      base = [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a), 1];
    }
    const fg = parse(getComputedStyle(element).color);
    const blended: [number, number, number, number] = [
      fg[0] * fg[3] + base[0] * (1 - fg[3]), fg[1] * fg[3] + base[1] * (1 - fg[3]), fg[2] * fg[3] + base[2] * (1 - fg[3]), 1,
    ];
    const [hi, lo] = [luminance(blended), luminance(base)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  });
}

for (const skin of SKINS) {
  test(`in the ${skin} skin the page renders and its text keeps contrast`, async ({ dashboard: page, daemon }) => {
    await api(daemon, "/api/ui/config", { skin }, "PUT");
    await enable(page, daemon);
    await page.reload();
    // Default is the stylesheet's own `:root`, so only another skin names itself on the document.
    if (skin === "default") await expect(page.locator("html")).not.toHaveAttribute("data-skin", /./);
    else await expect(page.locator("html")).toHaveAttribute("data-skin", skin);
    await glyph(page).click();
    const main = achievementsPage(page);
    await expect(main.getByRole("list", { name: "Level track" })).toBeVisible();
    const probes: [string, Locator][] = [
      ["unlocked item text", item(page, "First ship").locator(".achievement-item-text")],
      ["unlocked item name", item(page, "First ship").locator(".achievement-item-name")],
      ["locked item how-to", item(page, "First chat").locator(".achievement-item-text")],
      ["locked item name", item(page, "First chat").locator(".achievement-item-name")],
      ["gate tag", item(page, "First ship").locator(".achievement-tag")],
      ["eyebrow", main.locator(".achievements-eyebrow")],
      ["next stop label", main.locator(".next-stop-eyebrow")],
      ["ladder value", main.locator(".ladder-card-value").first()],
    ];
    for (const [what, probe] of probes) {
      const ratio = await textContrast(probe);
      expect(ratio, `${what} in ${skin} is ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
    await capture(page, `page-${skin}`, 2000);
  });
}
