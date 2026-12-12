import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";

/**
 * A resident on call: its loop is off, so the daemon never wakes it. It runs its opening turn,
 * stands by, and acts only when the operator talks to it. The Mode card authors it, a chip names
 * it on every surface, and a save that switches mode with a run live offers to restart it.
 *
 * No model tokens are spent: every agent binary is redirected by `e2e/fixtures/fake-agents.ts`,
 * whose Claude fake answers each prompt with "Mock reply to: <prompt>".
 */

const EVIDENCE = artifactsDir("residents-on-call");
const NAME = "Release desk";

async function capture(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
}

async function request<T>(daemon: DaemonHandle, path: string, body?: unknown, method = "POST"): Promise<T> {
  const response = await fetch(daemon.baseURL + path, body === undefined && method === "GET" ? {} : {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json() as Promise<T>;
}

type Run = { id: string; iteration: number; last_seq: number; loop_state: string; next_wake_at: number | null; profile_revision: number };
function live(daemon: DaemonHandle): Run | undefined {
  return withDaemonDb(daemon, db => db.prepare("SELECT * FROM resident_runs WHERE ended_at IS NULL AND launch_state = 'launched'").get() as Run | undefined);
}
function wakes(daemon: DaemonHandle): number {
  return withDaemonDb(daemon, db => (db.prepare("SELECT COUNT(*) AS n FROM resident_iterations WHERE trigger != 'launch'").get() as { n: number }).n);
}

/** A profile created through the API without a mode is on call; a one-second cadence would wake it at once if it looped. */
async function createOnCall(daemon: DaemonHandle): Promise<ResidentProfile> {
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  return request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: NAME }, persona: { personaId: personas.find((p) => p.name === "Code Risk Reviewer")!.id },
    workspace: { defaultRepoRoot: daemon.repo },
    execution: { model: "claude-fable-5" },
    loop: { delaySeconds: 1, minDelaySeconds: 1, maxDelaySeconds: 60 },
  } });
}

async function selectResidentDrawer(page: Page, daemon: DaemonHandle, residentPlacement: "drawer" | "fleet" = "drawer"): Promise<void> {
  await request(daemon, "/api/ui/config", { residentPlacement, residentDrawerPinned: false, layout: "board" }, "PUT");
  await page.evaluate((next) => {
    const raw = JSON.parse(window.localStorage.getItem("mission-control.ui") ?? "{}") as Record<string, unknown>;
    window.localStorage.setItem("mission-control.ui", JSON.stringify({ ...raw, ...next }));
  }, { residentPlacement, residentDrawerPinned: false, layout: "board" });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
}

const drawerOf = (page: Page): Locator => page.getByRole("complementary", { name: "Residents", exact: true });
const cardOf = (drawer: Locator): Locator =>
  drawer.getByRole("listitem").filter({ has: drawer.page().getByRole("button", { name: new RegExp(`^${NAME}, `) }) });

test("an on-call resident stands by without waking until a message arrives, then answers it", async ({ dashboard: page, daemon }) => {
  const profile = await createOnCall(daemon);
  expect(profile.settings.loop.enabled, "a profile created without a mode starts on call").toBe(false);
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "on-call-launch" });

  // The opening turn runs once and the run stands by: nothing scheduled.
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("waiting");
  expect(live(daemon)?.next_wake_at).toBeNull();

  await selectResidentDrawer(page, daemon);
  await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  const drawer = drawerOf(page);
  const card = cardOf(drawer);
  await expect(card.getByLabel("Mode: Wakes only when I talk to it")).toHaveText("on call");
  await expect(card.locator(".resident-loop-tag")).toHaveText(["standing by"]);
  await expect(card.getByRole("button", { name: "Run now", exact: true })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Pause", exact: true })).toHaveCount(0);
  await capture(page, "01-standing-by");

  // Many one-second cadences pass, and no wake is ever claimed.
  await page.waitForTimeout(4_000);
  expect(wakes(daemon), "an on-call resident is never woken by the cadence").toBe(0);
  expect(live(daemon)).toMatchObject({ loop_state: "waiting", next_wake_at: null, iteration: 1, last_seq: 1 });

  // Talk to it opens the conversation with the reply box ready; the message is what wakes it.
  await card.getByRole("button", { name: "Talk to it", exact: true }).click();
  const reply = page.getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeFocused();
  await reply.fill("What is blocking the release?");
  await reply.press("Enter");
  await expect(page.getByText("Mock reply to: What is blocking the release?")).toBeVisible({ timeout: 60_000 });
  await capture(page, "02-answered");

  // It answered, then stood by again: still no wake, nothing scheduled, no iteration counted.
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 30_000 }).toBe("waiting");
  await page.waitForTimeout(3_000);
  expect(wakes(daemon)).toBe(0);
  expect(live(daemon)).toMatchObject({ next_wake_at: null, iteration: 1 });
  await expect(page.getByRole("group", { name: `Resident ${NAME}` })).toContainText("standing by");
});

test("Talk to it in the dock clears a fleet filter that hides the resident, then opens its reply box", async ({ dashboard: page, daemon }) => {
  const profile = await createOnCall(daemon);
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "on-call-dock" });
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("waiting");

  // Board placement: the resident is a Board card, and a search that misses it hides it.
  await selectResidentDrawer(page, daemon, "fleet");
  const filter = page.getByPlaceholder("Filter (/)");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("/");
  await page.keyboard.type("no-such-session-zzz");
  await expect(filter).toHaveValue("no-such-session-zzz");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.locator("main.board .tile").filter({ hasText: NAME })).toHaveCount(0);

  await page.locator("header.topbar").getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  const dock = page.getByRole("dialog", { name: "Residents" });
  await expect(dock.locator(".residents-pop-row").first().getByLabel("Mode: Wakes only when I talk to it")).toHaveText("on call");
  // The Profiles list carries no mode chip: a fifth cell wrapped Launch onto its own line.
  await expect(dock.locator(".residents-pop-profiles .resident-mode-chip")).toHaveCount(0);
  await dock.getByRole("button", { name: "Talk to it", exact: true }).click();
  await expect(dock).toBeHidden();
  await expect(filter).toHaveValue("");
  await expect(page.getByPlaceholder(/^Reply to this session/)).toBeFocused();
});

test("the Mode card authors on call by default, hides the loop's settings, and asks before a save switches a live run", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1500, height: 1100 });
  await page.goto(`${daemon.baseURL}/#/residents`);
  const rail = page.getByRole("complementary", { name: "Resident profiles" });
  await rail.getByRole("button", { name: "New" }).click();
  const editor = page.getByRole("region", { name: "New resident profile" });
  const mode = editor.getByRole("region", { name: "Mode", exact: true });
  await expect(mode.getByRole("radio", { name: /^Wakes only when I talk to it/ })).toBeChecked();
  await expect(mode).toContainText("it is told at launch that its loop is off");
  // On call: only compaction is left of the loop card, and active hours are gone.
  await expect(editor.getByRole("region", { name: "Compaction", exact: true })).toBeVisible();
  await expect(editor.getByRole("region", { name: "Active hours", exact: true })).toHaveCount(0);
  await expect(editor.getByLabel("Loop prompt", { exact: true })).toHaveCount(0);
  await expect(editor.getByLabel("Spend per 24 hours (USD)", { exact: true })).toHaveCount(0);
  await expect(editor.getByLabel("Compact at context (%)")).toBeVisible();
  await capture(page, "03-editor-on-call");

  // A loop brings its settings back, kept as they were.
  await mode.getByRole("radio", { name: /^Keeps working on a loop/ }).check();
  await expect(editor.getByRole("region", { name: "Loop and guardrails", exact: true })).toBeVisible();
  await expect(editor.getByRole("region", { name: "Active hours", exact: true })).toBeVisible();
  await expect(editor.getByLabel("Wake cadence (seconds)")).toHaveValue("300");
  await mode.getByRole("radio", { name: /^Wakes only when I talk to it/ }).check();

  // The rail and Dispatch wear the mode too. Sidekick ships on call; Agent Shepherd loops.
  await expect(rail.getByRole("button", { name: /Sidekick/ })).toContainText("on call");
  await expect(rail.getByRole("button", { name: /Agent Shepherd/ })).toContainText("loop");

  // With a run live, switching mode on save says the run keeps its revision and offers a restart.
  const profile = await createOnCall(daemon);
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "on-call-switch" });
  await expect.poll(() => live(daemon)?.loop_state, { timeout: 60_000 }).toBe("waiting");
  await page.goto(`${daemon.baseURL}/#/residents/${profile.id}`);
  // The new draft above is unsaved; leaving it asks first.
  await page.getByRole("dialog", { name: "Leave with unsaved changes" }).getByRole("button", { name: "Discard and leave" }).click();
  const existing = page.getByRole("region", { name: `Resident profile ${NAME}` });
  await existing.getByRole("region", { name: "Mode", exact: true }).getByRole("radio", { name: /^Keeps working on a loop/ }).check();
  await existing.getByRole("button", { name: "Save", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `Switch ${NAME} to a loop?` });
  await expect(dialog).toContainText("1 run of this profile is live and keeps standing by");
  await expectContentClearsBorder(dialog);
  await capture(page, "04-switch-confirm");
  await dialog.getByRole("button", { name: "Save and restart 1 run" }).click();
  await expect(dialog).toHaveCount(0);
  // The replacement launches on the saved revision, on a loop.
  await expect.poll(() => live(daemon)?.profile_revision, { timeout: 60_000 }).toBe(2);
  await expect.poll(() => wakes(daemon), { timeout: 30_000 }).toBeGreaterThan(0);
});
