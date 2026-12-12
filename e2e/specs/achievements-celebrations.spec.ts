import { mkdirSync } from "node:fs";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { countsFromTodayLine } from "../../src/shared/achievement-celebrations.ts";
import type { AchievementsView } from "../../src/shared/achievements.ts";
import type { Session, Task } from "../../src/shared/types.ts";
import { voiceStateOff, type VoiceState } from "../../src/shared/voice.ts";

/**
 * Celebrations, through the real dashboard and daemon with the `achievements` preview on and
 * fake agents only.
 *
 * - An ordinary unlock is a ribbon under the title bar, led by its biggest unlock with "+n more";
 *   View opens the page at that item, and ✕ or its own timeout dismisses it.
 * - A level reached is the Level up dialog, Maestro's included ("Level 5 · Beyond Yegge 8", the
 *   top-level note in place of a next stop); the first enable's backfill and turning achievements
 *   back on are one summary dialog each.
 * - A spoken reply playing or push-to-talk held delays a celebration until the daemon's
 *   `voice_state` clears.
 * - While Away mode is on, an unlock never celebrates: it waits as a line on the "While you were
 *   away" card, through a restart and a lost response, until the dashboard's receipt claims it.
 *
 * Unlocks that set the scene are seeded straight into the daemon's database in a `celebrated`
 * batch (contract 6), so they never read as a celebration. Away and back is seeded too wherever
 * the card is read: claiming the card is itself that unlock, at the desk, and its own ribbon would
 * follow the card. Seeded merged pull requests stand in for history a real `gh` would observe.
 */

test.describe.configure({ timeout: 150_000 });

const EVIDENCE = artifactsDir("achievements-celebrations");
const SKINS = ["default", "daylight", "paper", "blueprint", "neon-dusk"] as const;

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

/** Screenshot into the gitignored evidence folder, only under `MC_E2E_EVIDENCE=1`. */
async function capture(target: Page | Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  if (!("mouse" in target)) await settled(target);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/achievements-celebrations/${name}.png`);
}

/** Wait for an element's own animations (a ribbon rising, a dialog opening) to settle. */
async function settled(target: Locator): Promise<void> {
  await target.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
}

async function setFlag(daemon: DaemonHandle, enabled: boolean): Promise<void> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "achievements", enabled }, "PUT");
}

/**
 * Insert one row, filling every NOT NULL column without a default that `values` leaves out, so a
 * seed names only what the achievement queries read.
 */
function insertRow(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string; type: string; notnull: number; dflt_value: unknown;
  }>;
  const row: Record<string, SQLInputValue> = {};
  for (const column of columns) {
    if (column.name in values) row[column.name] = values[column.name]!;
    else if (column.notnull && column.dflt_value === null) row[column.name] = /INT|REAL|NUM/i.test(column.type) ? 0 : "";
  }
  const names = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
    .run(...names.map((name) => row[name]!));
}

/**
 * Unlocks already celebrated: what a spec starts from, never celebrated again. Written before the
 * flag turns on when `beforeFlag`, so the tracker's own first enable finds them there.
 */
function seedCelebrated(daemon: DaemonHandle, keys: string[], ladders: Record<string, number> = {}, level = 0): void {
  const at = Date.now() - 3 * 86_400_000;
  withDaemonDb(daemon, (db) => {
    db.prepare(`INSERT INTO achievement_batches (id, kind, status, created_at, level_before, level_reached, merged_into)
      VALUES ('e2e-seed', 'backfill', 'celebrated', ?, 0, ?, NULL)`).run(at, level > 0 ? level : null);
    const unlock = db.prepare("INSERT INTO achievement_unlocks (key, unlocked_at, source, batch_id) VALUES (?, ?, 'backfill', 'e2e-seed')");
    for (const key of keys) unlock.run(key, at);
    const progress = db.prepare("INSERT INTO achievement_progress (key, value, updated_at) VALUES (?, ?, ?)");
    for (const [ladder, value] of Object.entries(ladders)) progress.run(ladder, value, at);
    db.prepare("INSERT OR IGNORE INTO achievement_meta (key, value) VALUES ('first_enabled_at', ?)").run(String(at));
  });
}

/** History for the first enable's backfill: `count` ship tasks done, each with a merged pull request. */
function seedMergedShips(daemon: DaemonHandle, count: number): void {
  const at = Date.now() - 10 * 86_400_000;
  withDaemonDb(daemon, (db) => {
    for (let i = 1; i <= count; i++) {
      const id = `e2e-shipped-${i}`;
      insertRow(db, "tasks", {
        id, title: `Shipped ${i}`, intent: "Something that merged.", kind: "ship", agent: "claude",
        repo_root: daemon.repo, status: "done", created_at: at, updated_at: at,
      });
      insertRow(db, "work_episode_prs", {
        episode_id: `e2e-episode-${i}`, repo_root: daemon.repo, session_id: `e2e-session-${i}`, task_id: id,
        pr_url: `https://github.com/example/repo/pull/${i}`, pr_state: "merged", merged_at: at, updated_at: at,
      });
    }
  });
}

function batchStatuses(daemon: DaemonHandle): Array<{ id: string; kind: string; status: string }> {
  return withDaemonDb(daemon, (db) => db.prepare(
    "SELECT id, kind, status FROM achievement_batches WHERE id <> 'e2e-seed' ORDER BY created_at",
  ).all() as Array<{ id: string; kind: string; status: string }>);
}

const view = (daemon: DaemonHandle) => api<AchievementsView>(daemon, "/api/achievements");

/** A real chat task, completed through the public route: Tasks completed · 1 and First chat. */
async function completeChatTask(daemon: DaemonHandle): Promise<void> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Talk it through", intent: "Talk through the session lifecycle.", kind: "chat",
    agent: "claude", runtime: "sdk", workflowId: null,
  });
  await expect.poll(async () => {
    const session = (await api<Session[]>(daemon, "/api/sessions")).find((candidate) => candidate.task?.id === task.id);
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  await api(daemon, `/api/tasks/${task.id}/complete`, { outcome: "Done" });
}

/** A recurring mission, which files a backlog task on a cadence and never launches an agent: On the calendar. */
async function createMission(daemon: DaemonHandle, name = "Nightly sweep"): Promise<void> {
  await api(daemon, "/api/schedules", {
    name,
    expression: "0 3 * * *",
    timezone: "UTC",
    overlapPolicy: "skip-active",
    missedPolicy: "coalesce-latest",
    template: { title: `${name} task`, intent: `Whatever ${name} is for.`, repoRoot: daemon.repo, kind: "ship" },
  });
}

/** A guided tour finished on its last step: Tour guide. */
async function finishTour(daemon: DaemonHandle): Promise<void> {
  await api(daemon, "/api/achievements/tour", { tourId: "setup", runId: `run-${Date.now()}`, state: "finished" });
}

async function setAway(daemon: DaemonHandle, away: boolean): Promise<void> {
  await api(daemon, "/api/away", { away }, "PUT");
}

const ribbon = (page: Page) => page.getByRole("status", { name: "Achievement unlocked" });
const levelUp = (page: Page) => page.getByRole("dialog", { name: "Level up" });
const backfillSummary = (page: Page) => page.getByRole("dialog", { name: "Achievements are on" });
const backOnSummary = (page: Page) => page.getByRole("dialog", { name: "Achievements are back on" });
const digestCard = (page: Page) => page.getByRole("dialog", { name: "While you were away" });
const anyCelebration = (page: Page) => ribbon(page).or(levelUp(page)).or(backfillSummary(page)).or(backOnSummary(page));

/** Seed, turn the preview on, and land on the fleet with the ✦ glyph drawn. */
async function open(page: Page, daemon: DaemonHandle, seed: () => void = () => undefined): Promise<void> {
  seed();
  await setFlag(daemon, true);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.getByRole("banner").getByRole("button", { name: "Achievements", exact: true })).toBeVisible();
}

test("a completed chat task is one ribbon led by Tasks completed · 1; View, ✕ and the timeout each dismiss one", async ({ dashboard: page, daemon }) => {
  // An empty history: the first enable has nothing to summarise, so no dialog comes first.
  await open(page, daemon);
  await completeChatTask(daemon);
  const shown = ribbon(page);
  await expect(shown).toBeVisible({ timeout: 20_000 });
  await expect(backfillSummary(page)).toHaveCount(0);
  // A tier beats a one-off: Tasks completed · 1 leads, First chat is the one more.
  await expect(shown.locator(".unlock-ribbon-name")).toHaveText("Tasks completed · 1");
  await expect(shown).toContainText("Ladder tier");
  await expect(shown.locator(".unlock-ribbon-more")).toContainText("+1 more");
  await expect(shown.locator(".unlock-ribbon-more")).toContainText("First chat");
  await expect(shown.getByRole("img", { name: "Level 0 of 5" })).toBeVisible();
  // It sits directly under the title bar, once it has finished rising into place.
  await settled(shown);
  const bar = await page.getByRole("banner").boundingBox();
  const box = await shown.boundingBox();
  expect(Math.abs(box!.y - (bar!.y + bar!.height)), `ribbon ${JSON.stringify(box)} under bar ${JSON.stringify(bar)}`).toBeLessThanOrEqual(2);
  await capture(page, "ribbon-tasks-completed");
  // Shown once: its batch is acknowledged, so the daemon no longer lists it as pending.
  await expect.poll(async () => (await view(daemon)).batches.length).toBe(0);

  await shown.getByRole("button", { name: "View on your track" }).click();
  await expect(page).toHaveURL(/#\/achievements\?item=tasks-completed(:|%3A)1$/);
  const card = page.getByRole("region", { name: "Ladders" }).getByRole("listitem").filter({ hasText: "Tasks completed" });
  await expect(card).toHaveAttribute("aria-current", "true");
  await expect(ribbon(page)).toHaveCount(0);

  // ✕ dismisses the next one.
  await createMission(daemon);
  await expect(ribbon(page).locator(".unlock-ribbon-name")).toHaveText("On the calendar", { timeout: 20_000 });
  await expect(ribbon(page)).toContainText("That's 1 of 3 for Squad; Three at once and PRs shipped · 50 are still needed.");
  await ribbon(page).getByRole("button", { name: "Dismiss achievement" }).click();
  await expect(ribbon(page)).toHaveCount(0);

  // Left alone, one dismisses itself after its seven seconds.
  await page.mouse.move(5, 5);
  await finishTour(daemon);
  await expect(ribbon(page).locator(".unlock-ribbon-name")).toHaveText("Tour guide", { timeout: 20_000 });
  const appeared = Date.now();
  await expect(ribbon(page)).toHaveCount(0, { timeout: 15_000 });
  expect(Date.now() - appeared).toBeGreaterThan(5_000);
});

test("reaching Squad is the Level up dialog, and its content clears the border", async ({ dashboard: page, daemon }) => {
  await open(page, daemon, () => seedCelebrated(
    daemon,
    ["first-ship", "three-at-once", "prs-shipped:1", "prs-shipped:10", "prs-shipped:50"],
    { "prs-shipped": 50 },
    1,
  ));
  await createMission(daemon);
  const dialog = levelUp(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  // Modal: focus moves in and Tab stays inside.
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  for (let i = 0; i < 4; i++) await page.keyboard.press("Tab");
  expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await expect(dialog.getByRole("heading", { name: "Squad" })).toBeVisible();
  await expect(dialog).toContainText("Level 2 · Yegge level 6");
  // What earned it is named from Squad's gates in the catalogue.
  await expect(dialog).toContainText("You earned Three at once, PRs shipped · 50 and On the calendar: about 3 to 5 agents in parallel.");
  await expect(dialog).toContainText("Next stop · 3 Fleet");
  await expect(dialog).toContainText("Also unlocked: On the calendar");
  await expect(ribbon(page)).toHaveCount(0);
  await expectContentClearsBorder(dialog);
  await capture(dialog, "level-up-dialog");
  await dialog.getByRole("button", { name: "View your track" }).click();
  await expect(page).toHaveURL(/#\/achievements$/);
  await expect(levelUp(page)).toHaveCount(0);
  await expect(page.getByRole("main")).toContainText(/Level 2 of 5/);
});

/**
 * A task with two repositories whose pull request merged in both: its primary's on its binding,
 * its secondary's on `work_episode_prs`. Written while the daemon runs, after the flag is on, so
 * only a live read finds it.
 */
function seedCrossRepositoryShip(daemon: DaemonHandle): void {
  const at = Date.now() - 60_000;
  withDaemonDb(daemon, (db) => {
    insertRow(db, "tasks", {
      id: "e2e-cross-repo", title: "Ship across two repositories", intent: "One change in two repositories.", kind: "ship",
      agent: "claude", repo_root: daemon.repo, status: "done", created_at: at, updated_at: at,
    });
    insertRow(db, "task_repos", { task_id: "e2e-cross-repo", repo_root: `${daemon.repo}-lib`, position: 0 });
    insertRow(db, "task_work_episode_bindings", {
      task_id: "e2e-cross-repo", episode_id: "e2e-cross-episode", session_id: "e2e-cross-session", agent_session_id: "e2e-cross-session",
      pr_url: "https://github.com/example/repo/pull/501", merged_at: at, bound_at: at, updated_at: at,
    });
    insertRow(db, "work_episode_prs", {
      episode_id: "e2e-cross-episode", repo_root: `${daemon.repo}-lib`, session_id: "e2e-cross-session", task_id: "e2e-cross-repo",
      pr_url: "https://github.com/example/lib/pull/502", pr_state: "merged", merged_at: at, updated_at: at,
    });
  });
}

test("reaching Maestro is the Level up dialog: Beyond Yegge 8, and the top-level note in place of a next stop", async ({ dashboard: page, daemon }) => {
  // Level 4, with every Maestro gate but Cross-repository ship already earned and celebrated.
  await open(page, daemon, () => seedCelebrated(
    daemon,
    [
      "first-ship", "three-at-once", "prs-shipped:1", "prs-shipped:10", "prs-shipped:50", "on-the-calendar",
      "ten-at-once", "prs-shipped:100", "prs-shipped:250", "standing-orders", "command-deck", "your-own-resident", "workflow-author",
      "ensembles-run:1", "ensembles-run:5", "all-stations",
      "spoken-messages:10", "spoken-messages:50", "spoken-messages:100", "spoken-messages:250", "spoken-messages:500",
    ],
    { "prs-shipped": 250, "ensembles-run": 5, "spoken-messages": 500 },
    4,
  ));
  await expect.poll(async () => (await view(daemon)).level).toBe(4);
  seedCrossRepositoryShip(daemon);
  // A task reaching done makes Cross-repository ship read its records again.
  await completeChatTask(daemon);
  const dialog = levelUp(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByRole("heading", { name: "Maestro" })).toBeVisible();
  await expect(dialog).toContainText("Level 5 · Beyond Yegge 8");
  await expect(dialog).not.toContainText(/Yegge (level )?null/);
  await expect(dialog).toContainText(
    "You earned Ensembles run · 5, All stations, Spoken messages · 500 and Cross-repository ship: conducting ensembles and residents by voice, across repositories.",
  );
  // The top level: no next stop, the note instead, and the track's sixth station is the current one.
  await expect(dialog).not.toContainText("Next stop");
  await expect(dialog).toContainText("The highest level for now; more may come in a later release.");
  const track = dialog.getByRole("list", { name: "Level track" });
  await expect(track.locator(":scope > li")).toHaveCount(6);
  await expect(track.locator("[aria-current=step]")).toContainText("Maestro");
  await expect(track.locator("[aria-current=step] .level-yegge")).toHaveText("Beyond Yegge 8");
  await expect(dialog).toContainText(/Also unlocked: .*Cross-repository ship/);
  await expect(ribbon(page)).toHaveCount(0);
  await expectContentClearsBorder(dialog);
  await capture(dialog, "level-up-maestro");
  expect((await view(daemon)).level).toBe(5);
  await dialog.getByRole("button", { name: "View your track" }).click();
  await expect(page).toHaveURL(/#\/achievements$/);
  await expect(page.getByRole("main")).toContainText(/Level 5 of 5/);
});

test("the first enable's backfill is one summary dialog with its counts and what counts from today", async ({ dashboard: page, daemon }) => {
  await open(page, daemon, () => seedMergedShips(daemon, 3));
  const dialog = backfillSummary(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(dialog).toContainText("Your starting point");
  await expect(dialog).toContainText(/You've already earned \d+ achievements and reached level 1, Solo\./);
  await expect(dialog).toContainText(/From your history: 1 first-time and \d+ ladder tiers\./);
  await expect(dialog).toContainText(countsFromTodayLine());
  await expect(ribbon(page)).toHaveCount(0);
  await expectContentClearsBorder(dialog);
  await capture(dialog, "backfill-default");
  await dialog.getByRole("button", { name: "Later" }).click();
  await expect(dialog).toHaveCount(0);
  // One summary: nothing follows it.
  await page.waitForTimeout(1_500);
  await expect(anyCelebration(page)).toHaveCount(0);
});

test("turning achievements back on is one back-on dialog listing what was earned while they were off", async ({ dashboard: page, daemon }) => {
  await open(page, daemon);
  await api(daemon, "/api/ui/config", { achievementsEnabled: false }, "PUT");
  await createMission(daemon);
  await expect.poll(() => batchStatuses(daemon).map((batch) => batch.status)).toEqual(["quiet"]);
  await expect(anyCelebration(page)).toHaveCount(0);
  await api(daemon, "/api/ui/config", { achievementsEnabled: true }, "PUT");
  const dialog = backOnSummary(page);
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(dialog).toContainText("1 earned while they were off");
  await expect(dialog.getByRole("list", { name: "Earned while they were off" })).toContainText("On the calendar.");
  await expectContentClearsBorder(dialog);
  await capture(dialog, "back-on-default");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toHaveCount(0);
  await page.waitForTimeout(1_500);
  await expect(anyCelebration(page)).toHaveCount(0);
});

/**
 * Let the spec push `voice_state` frames into the dashboard's own event stream, after the
 * daemon's. The daemon owns voice; a fake agent has no speech, so the frames are scripted.
 */
async function scriptVoice(page: Page): Promise<(state: VoiceState) => Promise<void>> {
  type Scripted = Window & { pushVoiceState(state: unknown): void };
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url) !== "/events") return;
        (window as unknown as Scripted).pushVoiceState = (state) => {
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "voice_state", state }) }));
        };
      }
    };
  });
  return (state) => page.evaluate((frame) => (window as unknown as Scripted).pushVoiceState(frame), state as unknown);
}

function speaking(): VoiceState {
  const off = voiceStateOff();
  return {
    ...off,
    mode: "listening",
    speech: { ...off.speech, job: { id: "e2e-reply", purpose: "reply", state: "speaking", cardId: null } as VoiceState["speech"]["job"] },
  };
}

for (const [hold, frame] of [
  ["a spoken reply playing", speaking],
  ["push-to-talk held", (): VoiceState => ({ ...voiceStateOff(), mode: "push-to-talk" })],
] as const) {
  test(`${hold} delays the ribbon until a clear voice_state arrives`, async ({ dashboard: page, daemon }) => {
    const push = await scriptVoice(page);
    await open(page, daemon);
    // The fixture already loaded the fleet: reload so the scripted stream is the one in use.
    await page.reload();
    await expect(page.getByRole("banner").getByRole("button", { name: "Achievements", exact: true })).toBeVisible();
    await page.waitForFunction(() => typeof (window as unknown as { pushVoiceState?: unknown }).pushVoiceState === "function");
    await push(frame());
    await finishTour(daemon);
    await expect.poll(async () => (await view(daemon)).batches.length, { timeout: 20_000 }).toBe(1);
    // Pending, and held: nothing is drawn and nothing acknowledged.
    await page.waitForTimeout(2_000);
    await expect(ribbon(page)).toHaveCount(0);
    expect((await view(daemon)).batches.length).toBe(1);
    await push(voiceStateOff());
    await expect(ribbon(page).locator(".unlock-ribbon-name")).toHaveText("Tour guide");
  });
}

test("a ribbon showing when a reply starts speaking steps aside and returns; pointer and focus pause it apart, and Tab walks its buttons", async ({ dashboard: page, daemon }) => {
  const push = await scriptVoice(page);
  await open(page, daemon);
  await page.reload();
  await expect(page.getByRole("banner").getByRole("button", { name: "Achievements", exact: true })).toBeVisible();
  await page.waitForFunction(() => typeof (window as unknown as { pushVoiceState?: unknown }).pushVoiceState === "function");
  await finishTour(daemon);
  const shown = ribbon(page);
  await expect(shown.locator(".unlock-ribbon-name")).toHaveText("Tour guide", { timeout: 20_000 });

  // A hold that starts while it shows suspends it rather than talking over the reply.
  await push(speaking());
  await expect(ribbon(page)).toHaveCount(0);
  await push(voiceStateOff());
  await expect(shown.locator(".unlock-ribbon-name")).toHaveText("Tour guide");

  // Focus pauses it, and the pointer passing over and leaving does not undo that.
  const viewButton = shown.getByRole("button", { name: "View on your track" });
  await viewButton.focus();
  await expect(shown).toHaveClass(/is-paused/);
  await shown.hover();
  await page.mouse.move(5, 5);
  await expect(shown).toHaveClass(/is-paused/);
  // Tab moves to its next button natively instead of acting as a session shortcut.
  await page.keyboard.press("Tab");
  await expect(shown.getByRole("button", { name: "Dismiss achievement" })).toBeFocused();
  // The pointer resting on it keeps it paused once focus leaves.
  await shown.hover();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(shown).toHaveClass(/is-paused/);
  await page.mouse.move(5, 5);
  await expect(shown).not.toHaveClass(/is-paused/);
  await expect(ribbon(page)).toHaveCount(0, { timeout: 15_000 });
});

test("an unlock while away is a line on the card, not a ribbon, and nothing follows the receipt", async ({ dashboard: page, daemon }) => {
  await open(page, daemon, () => seedCelebrated(daemon, ["away-and-back"]));
  await setAway(daemon, true);
  await finishTour(daemon);
  await expect.poll(() => batchStatuses(daemon).map((batch) => batch.status), { timeout: 20_000 }).toEqual(["digest"]);
  await page.waitForTimeout(1_500);
  await expect(ribbon(page)).toHaveCount(0);
  expect((await view(daemon)).batches).toEqual([]);

  await setAway(daemon, false);
  const card = digestCard(page);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.locator(".away-digest-achievement")).toContainText("Tour guide");
  await expect(card).toContainText("1 achievement");
  await expect.poll(() => batchStatuses(daemon).map((batch) => batch.status)).toEqual(["digest-claimed"]);
  await capture(card, "away-card-tour-guide");
  await card.getByRole("button", { name: "Open achievements" }).click();
  await expect(page).toHaveURL(/#\/achievements$/);
  await expect(card).toHaveCount(0);
  await page.waitForTimeout(2_000);
  await expect(anyCelebration(page)).toHaveCount(0);
  await expect(digestCard(page)).toHaveCount(0);
});

test("lines waiting through a restart before the receipt still reach the card, once", async ({ dashboard: page, daemon }) => {
  await open(page, daemon, () => seedCelebrated(daemon, ["away-and-back"]));
  await setAway(daemon, true);
  await createMission(daemon);
  await expect.poll(() => batchStatuses(daemon).map((batch) => batch.status), { timeout: 20_000 }).toEqual(["digest"]);
  // No dashboard open from here: the return happens with nobody to read the card.
  await page.goto("about:blank");
  await setAway(daemon, false);
  await daemon.shutdown();
  await daemon.restart();
  expect(batchStatuses(daemon).map((batch) => batch.status)).toEqual(["digest"]);
  expect((await view(daemon)).awayDigestWaiting).toBe(true);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  const card = digestCard(page);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.locator(".away-digest-achievement")).toContainText("On the calendar");
  await expect.poll(() => batchStatuses(daemon).map((batch) => batch.status)).toEqual(["digest-claimed"]);
  expect((await view(daemon)).awayDigestWaiting).toBe(false);
  await expect(anyCelebration(page)).toHaveCount(0);
  await card.getByRole("button", { name: "Dismiss" }).first().click();
  await page.waitForTimeout(1_500);
  await expect(anyCelebration(page)).toHaveCount(0);
  // Claimed: a reload brings no card back.
  await page.reload();
  await page.waitForTimeout(2_000);
  await expect(digestCard(page)).toHaveCount(0);
});

test("a lost digest response leaves the lines waiting, and the next read shows them and claims them", async ({ dashboard: page, daemon }) => {
  await open(page, daemon, () => seedCelebrated(daemon, ["away-and-back"]));
  await setAway(daemon, true);
  await createMission(daemon);
  await expect.poll(() => batchStatuses(daemon).map((batch) => batch.status), { timeout: 20_000 }).toEqual(["digest"]);

  let aborted = 0;
  await page.route("**/api/away/digest", async (route) => {
    aborted += 1;
    await route.abort();
  });
  await setAway(daemon, false);
  await expect.poll(() => aborted, { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(digestCard(page)).toHaveCount(0);
  expect(batchStatuses(daemon).map((batch) => batch.status)).toEqual(["digest"]);
  await page.unroute("**/api/away/digest");

  // No reload: the next Away poll reads the waiting lines again. A restart is its own test above.
  const card = digestCard(page);
  await expect(card).toBeVisible({ timeout: 15_000 });
  await expect(card.locator(".away-digest-achievement")).toContainText("On the calendar");
  await expect.poll(() => batchStatuses(daemon).map((batch) => batch.status)).toEqual(["digest-claimed"]);
  await expect(anyCelebration(page)).toHaveCount(0);
});

test("a first enable while away is no summary dialog; the card leads with the backfill line", async ({ dashboard: page, daemon }) => {
  await setAway(daemon, true);
  await open(page, daemon, () => {
    seedMergedShips(daemon, 3);
    seedCelebrated(daemon, ["away-and-back"]);
  });
  await expect.poll(() => batchStatuses(daemon).map((batch) => `${batch.kind}:${batch.status}`), { timeout: 20_000 })
    .toEqual(["backfill:digest"]);
  await page.waitForTimeout(1_500);
  await expect(backfillSummary(page)).toHaveCount(0);

  await setAway(daemon, false);
  const card = digestCard(page);
  await expect(card).toBeVisible({ timeout: 15_000 });
  const lines = card.locator(".away-digest-achievement");
  await expect(lines.first()).toContainText(/You've already earned \d+ achievements and reached level 1, Solo\./);
  await expect(card).toContainText(countsFromTodayLine());
  await capture(card, "away-summary-default");
  await card.getByRole("button", { name: "Dismiss" }).first().click();
  await expect(card).toHaveCount(0);
  await page.waitForTimeout(2_000);
  await expect(anyCelebration(page)).toHaveCount(0);
});

/**
 * One batch as the tracker would have written it, for the skins pass: what it draws is the same
 * whether a source or the spec wrote the row, and seeding each in turn keeps the pass short.
 */
function seedBatch(daemon: DaemonHandle, id: string, status: "pending" | "digest", keys: string[], levelBefore: number, levelReached: number | null): void {
  const at = Date.now();
  withDaemonDb(daemon, (db) => {
    db.prepare(`INSERT INTO achievement_batches (id, kind, status, created_at, level_before, level_reached, merged_into)
      VALUES (?, 'live', ?, ?, ?, ?, NULL)`).run(id, status, at, levelBefore, levelReached);
    const unlock = db.prepare("INSERT INTO achievement_unlocks (key, unlocked_at, source, batch_id) VALUES (?, ?, 'live', ?)");
    for (const key of keys) unlock.run(key, at, id);
  });
}

/** Seed with no dashboard open, then load the fleet: a window still reading the view would show the
 * batch and acknowledge or claim it first, leaving the load under test nothing to draw. */
async function seedThenLoad(page: Page, daemon: DaemonHandle, seed: () => void): Promise<void> {
  await page.goto("about:blank");
  seed();
  await page.goto(`${daemon.baseURL}/#/fleet`);
}

for (const skin of SKINS) {
  test(`in the ${skin} skin the ribbon, the Level up dialog and the card's lines render`, async ({ dashboard: page, daemon }) => {
    await api(daemon, "/api/ui/config", { skin }, "PUT");
    await open(page, daemon, () => seedCelebrated(
      daemon,
      ["first-ship", "three-at-once", "prs-shipped:1", "prs-shipped:10", "prs-shipped:50", "away-and-back"],
      { "prs-shipped": 50 },
      1,
    ));
    await page.setViewportSize({ width: 1440, height: 900 });

    await seedThenLoad(page, daemon, () => seedBatch(daemon, "e2e-ribbon", "pending", ["tour-guide", "first-chat"], 1, null));
    if (skin === "default") await expect(page.locator("html")).not.toHaveAttribute("data-skin", /./);
    else await expect(page.locator("html")).toHaveAttribute("data-skin", skin);
    // Two one-offs that gate nothing: the catalogue's order leads.
    await expect(ribbon(page).locator(".unlock-ribbon-name")).toHaveText("First chat", { timeout: 20_000 });
    await expect(ribbon(page)).toContainText("+1 more");
    await expect(ribbon(page)).toHaveCSS("position", "fixed");
    await page.mouse.move(5, 5);
    await settled(ribbon(page));
    await capture(page, `ribbon-${skin}`);
    await ribbon(page).getByRole("button", { name: "Dismiss achievement" }).click();
    await expect.poll(async () => (await view(daemon)).batches.length).toBe(0);

    await seedThenLoad(page, daemon, () => seedBatch(daemon, "e2e-level", "pending", ["on-the-calendar"], 1, 2));
    const dialog = levelUp(page);
    await expect(dialog.getByRole("heading", { name: "Squad" })).toBeVisible({ timeout: 20_000 });
    await expectContentClearsBorder(dialog);
    await settled(dialog);
    await capture(page, `level-up-${skin}`);
    await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await view(daemon)).batches.length).toBe(0);

    await seedThenLoad(page, daemon, () => seedBatch(daemon, "e2e-away", "digest", ["tasks-completed:1", "first-fix"], 2, null));
    const card = digestCard(page);
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.locator(".away-digest-achievement")).toHaveCount(2);
    await settled(card);
    await capture(page, `away-card-${skin}`);
  });
}
