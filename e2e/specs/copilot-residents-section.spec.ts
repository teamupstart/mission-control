import { mkdirSync } from "node:fs";

import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";

// Copilot as a system resident (Phase 2 of `docs/plans/copilot/`): turning the `copilot` flag on
// starts it with no click; it appears only in its own Copilot section of the Residents page, never
// in the drawer, dock or Board; a customized spend cap is marked Overridden and restarts it; and
// Reset to defaults clears the marker. No model tokens are spent: the Claude Agent SDK is the fake
// from `fixtures/fake-agents.ts`.

const PROFILE_ID = "builtin:copilot";
const SPEND = "Spend per 24 hours (USD)";
const EVIDENCE = artifactsDir("copilot-residents-section");

async function capture(target: Locator | Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  const page = "page" in target ? target.page() : target;
  await page.mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  // oxlint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/copilot-residents-section/${name}.png`);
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

/** Copilot's open runs, read from the daemon's own database. */
function liveCopilotRuns(daemon: DaemonHandle): Array<{ id: string; profile_revision: number; task_id: string }> {
  return withDaemonDb(daemon, (db) => db.prepare(
    "SELECT id, profile_revision, task_id FROM resident_runs WHERE profile_id = ? AND ended_at IS NULL AND launch_state != 'failed'",
  ).all(PROFILE_ID)) as Array<{ id: string; profile_revision: number; task_id: string }>;
}

/** Turn the flag on and wait for the supervisor's first run to be running. */
async function startCopilot(daemon: DaemonHandle): Promise<{ id: string; profile_revision: number; task_id: string }> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "copilot", enabled: true }, "PUT");
  await expect.poll(async () => {
    const tasks = await api<Array<{ id: string; kind: string; status: string }>>(daemon, "/api/tasks");
    const run = liveCopilotRuns(daemon)[0];
    return run ? tasks.find((task) => task.id === run.task_id)?.status ?? null : null;
  }, { timeout: 60_000 }).toBe("running");
  const runs = liveCopilotRuns(daemon);
  expect(runs).toHaveLength(1);
  return runs[0]!;
}

async function setPlacement(page: Page, daemon: DaemonHandle, residentPlacement: "fleet" | "drawer"): Promise<void> {
  const next = { residentPlacement, residentDrawerPinned: false, layout: "board" };
  await api(daemon, "/api/ui/config", next, "PUT");
  await page.evaluate((config) => {
    const raw = JSON.parse(window.localStorage.getItem("mission-control.ui") ?? "{}") as Record<string, unknown>;
    window.localStorage.setItem("mission-control.ui", JSON.stringify({ ...raw, ...config }));
  }, next);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
}

const copilotEditor = (page: Page): Locator => page.getByRole("region", { name: "Resident profile Copilot" });

test("Copilot's daily wake starts without active hours and a chosen schedule persists", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await startCopilot(daemon);
  await page.goto(`${daemon.baseURL}/#/residents/${encodeURIComponent(PROFILE_ID)}`);
  const editor = copilotEditor(page);
  const sources = editor.getByRole("region", { name: "MCP servers" });
  await expect(sources.getByRole("radio", { name: "All native sources (not pinned)" })).toBeChecked();
  await expect(sources.getByRole("checkbox", { name: "Disable claude.ai connectors" })).not.toBeChecked();
  await capture(sources, "copilot-native-default");
  await sources.getByRole("radio", { name: "Pinned at launch" }).check();
  const hours = editor.getByRole("region", { name: "Active hours", exact: true });
  const toggle = hours.getByRole("checkbox", { name: "Sleep outside active hours" });
  await expect(toggle).not.toBeChecked();
  await expect(hours.getByRole("status")).toHaveText(/^Always awake/);
  await toggle.check();
  await editor.getByRole("button", { name: "Save" }).click();
  await expect.poll(async () => (await api<{ overrides: { schedule?: { enabled?: boolean } } }>(
    daemon, `/api/residents/profiles/${encodeURIComponent(PROFILE_ID)}/overrides`,
  )).overrides.schedule?.enabled).toBe(true);
  await page.reload();
  await expect(toggle).toBeChecked();
  await expect(sources.getByRole("radio", { name: "Pinned at launch" })).toBeChecked();
});

test("the flag on starts Copilot, shown only in its own section of the Residents page", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1100 });
  // Off, nothing exists and nothing is shown.
  await page.goto(`${daemon.baseURL}/#/residents`);
  const rail = page.getByRole("complementary", { name: "Resident profiles" });
  await expect(rail.getByRole("button").filter({ hasText: "Agent Shepherd" })).toHaveCount(1);
  await expect(rail.getByText("Copilot", { exact: true })).toHaveCount(0);
  expect(liveCopilotRuns(daemon)).toHaveLength(0);

  const run = await startCopilot(daemon);
  expect(run.profile_revision).toBe(1);
  // Its session exists: it is hidden from the board surfaces, not missing.
  const tasks = await api<Array<{ id: string; sessionId: string | null }>>(daemon, "/api/tasks");
  const sessionId = tasks.find((task) => task.id === run.task_id)?.sessionId;
  expect(sessionId).toBeTruthy();

  // Board placement (fleet): no Board column holds it, and the dock counts no live resident.
  await setPlacement(page, daemon, "fleet");
  const dock = page.locator("header.topbar").getByRole("button", { name: "Residents - 0 live", exact: true });
  await expect(dock).toBeVisible();
  await expect(page.locator(".board-col", { hasText: "Copilot" })).toHaveCount(0);
  // Nor does the header count its session on the fleet.
  await expect(page.locator("header.topbar .pulse")).toContainText("0sessions");
  await expect(page.getByText("no sessions open", { exact: true })).toBeVisible();
  await dock.click();
  const pop = page.getByRole("dialog", { name: "Residents", exact: true });
  await expect(pop).toContainText("No residents are running.");
  await expect(pop.getByText("Copilot", { exact: true })).toHaveCount(0);
  await expect(pop.getByRole("button", { name: /Launch Copilot/ })).toHaveCount(0);
  await capture(page, "01-board-and-dock-without-copilot");
  await page.keyboard.press("Escape");

  // Drawer placement: the drawer lists no Copilot card either.
  await setPlacement(page, daemon, "drawer");
  await page.locator("header.topbar").getByRole("button", { name: "Residents - 0 live", exact: true }).click();
  const drawer = page.getByRole("complementary", { name: "Residents", exact: true });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText("Copilot", { exact: true })).toHaveCount(0);
  await expect(page.locator(".board-col", { hasText: "Copilot" })).toHaveCount(0);
  await capture(page, "02-drawer-without-copilot");

  // The Residents page: a Copilot group above Built-in, opening its own editor.
  await page.goto(`${daemon.baseURL}/#/residents`);
  await expect(rail.getByRole("button").filter({ hasText: "Copilot" }).filter({ hasText: "system" })).toHaveCount(1);
  // Group labels are drawn in capitals, so compare case-insensitively.
  const railText = (await rail.innerText()).replace(/\s+/g, " ").toLowerCase();
  expect(railText.indexOf("built-in")).toBeGreaterThan(-1);
  expect(railText.indexOf("copilot")).toBeLessThan(railText.indexOf("built-in"));
  await rail.getByRole("button").filter({ hasText: "Copilot" }).filter({ hasText: "system" }).click();
  const editor = copilotEditor(page);
  await expect(editor).toContainText("Ships with Mission Control · revision 1.");
  await expect(editor.getByRole("status").filter({ hasText: /^Running\./ })).toBeVisible();
  await expect(editor.getByRole("button", { name: "Launch" })).toHaveCount(0);
  await expect(editor.getByRole("button", { name: /Duplicate/ })).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Archive" })).toHaveCount(0);
  await expect(editor.getByRole("button", { name: "Reset to defaults" })).toBeDisabled();
  await expect(editor.getByLabel(SPEND, { exact: true })).toHaveValue("10");
  // Its Persona and authority are Mission Control's: shown, never editable.
  await expect(editor.getByRole("combobox", { name: "Persona" })).toBeDisabled();
  // It runs only on a harness that can withhold its built-in tools, so Codex is not offered.
  const harnessPicker = editor.getByRole("combobox", { name: "Harness" });
  await expect(harnessPicker).toHaveValue("claude");
  await expect(harnessPicker.getByRole("option")).toHaveText(["Claude Code"]);
  // And the daemon refuses an override that names one anyway.
  const overrides = await (await fetch(`${daemon.baseURL}/api/residents/profiles/${encodeURIComponent(PROFILE_ID)}/overrides`)).json() as { revision: number };
  const onCodex = await fetch(`${daemon.baseURL}/api/residents/profiles/${encodeURIComponent(PROFILE_ID)}/overrides`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedRevision: overrides.revision, overrides: { execution: { agent: "codex" } } }),
  });
  expect(onCodex.status).toBe(400);
  expect(((await onCodex.json()) as { error: string }).error).toMatch(/built-in tools cannot be limited/);
  // Its model fallback is not editable either: it ships with Mission Control (Phase 5), so the
  // Advanced row is not drawn for it, while an ordinary resident's editor draws it, and the daemon
  // refuses an override naming one.
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "resident-model-fallback", enabled: true }, "PUT");
  await expect(rail.getByRole("button").filter({ hasText: "Agent Shepherd" })).toHaveCount(1);
  await rail.getByRole("button").filter({ hasText: "Agent Shepherd" }).click();
  await expect(page.getByRole("region", { name: "Harness, model and effort", exact: true })
    .locator("summary").filter({ hasText: "Advanced: model fallback" })).toBeVisible();
  await rail.getByRole("button").filter({ hasText: "Copilot" }).filter({ hasText: "system" }).click();
  await expect(editor.getByRole("region", { name: "Harness, model and effort", exact: true })).toBeVisible();
  await expect(editor.getByText("Advanced: model fallback")).toHaveCount(0);
  const withFallback = await fetch(`${daemon.baseURL}/api/residents/profiles/${encodeURIComponent(PROFILE_ID)}/overrides`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expectedRevision: overrides.revision, overrides: { execution: { fallback: { agent: "codex" } } } }),
  });
  expect(withFallback.status).toBe(400);
  expect(((await withFallback.json()) as { error: string }).error).toMatch(/model fallback ships with Mission Control and cannot be changed/);
  await expect(page.getByRole("region", { name: "Live run of Copilot" })).toContainText("Revision 1");
  await capture(page.locator("main.residents-page"), "03-copilot-section");

  // Reset state on Copilot, whose run is always live, ends that run, clears its state and starts
  // it again (Phase 4): it is no longer refused.
  const before = liveCopilotRuns(daemon)[0]!.id;
  await editor.getByRole("button", { name: "Reset state" }).click();
  const confirm = page.getByRole("dialog", { name: "Reset resident state" });
  await expect(confirm).toContainText("starts Copilot again");
  await confirm.getByRole("button", { name: "Delete saved state" }).click();
  await expect.poll(() => liveCopilotRuns(daemon).map((run) => run.id), { timeout: 60_000 }).not.toContain(before);
  await expect.poll(() => liveCopilotRuns(daemon).length, { timeout: 60_000 }).toBe(1);
  await expect(editor.getByRole("alert").filter({ hasText: /Complete and close every run/ })).toHaveCount(0);
  await capture(editor, "04-reset-state-restarts");

  // Launching it by hand is refused at the daemon too.
  const launch = await fetch(`${daemon.baseURL}/api/residents/profiles/${encodeURIComponent(PROFILE_ID)}/launch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repoRoot: null, requestId: "by-hand" }),
  });
  expect(launch.status).toBe(409);
  expect(liveCopilotRuns(daemon)).toHaveLength(1);
});

test("a customized spend cap is marked Overridden and restarts Copilot; Reset to defaults clears it", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1500, height: 1100 });
  const first = await startCopilot(daemon);
  await page.goto(`${daemon.baseURL}/#/residents/${encodeURIComponent(PROFILE_ID)}`);
  const editor = copilotEditor(page);
  const spend = editor.getByLabel(SPEND, { exact: true });
  await expect(spend).toHaveValue("10");
  const marker = editor.getByRole("listitem").filter({ hasText: `Overridden: ${SPEND}` });
  await expect(marker).toHaveCount(0);

  await spend.fill("4");
  await expect(marker).toBeVisible();
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toContainText("Ships with Mission Control · revision 2.");
  await expect(marker).toBeVisible();
  await expect(editor.getByRole("button", { name: "Reset to defaults" })).toBeEnabled();
  const stored = await api<{ overrides: unknown; revision: number }>(daemon, `/api/residents/profiles/${encodeURIComponent(PROFILE_ID)}/overrides`);
  expect(stored).toMatchObject({ revision: 2, overrides: { loop: { spendCapUsd: 4 } } });
  await capture(page.locator("main.residents-page"), "05-spend-cap-overridden");
  const loopCard = editor.getByRole("region", { name: "Loop and guardrails" });
  await loopCard.scrollIntoViewIfNeeded();
  await capture(loopCard, "05b-spend-cap-marker");

  // Copilot restarts on the new revision once it is idle: one live run, a new one, on revision 2.
  await expect.poll(() => {
    const runs = liveCopilotRuns(daemon);
    return runs.length === 1 && runs[0]!.id !== first.id ? runs[0]!.profile_revision : null;
  }, { timeout: 60_000 }).toBe(2);
  await expect(page.getByRole("region", { name: "Live run of Copilot" })).toContainText("Revision 2");

  await editor.getByRole("button", { name: "Reset to defaults" }).click();
  await expect(editor).toContainText("Ships with Mission Control · revision 3.");
  await expect(marker).toHaveCount(0);
  await expect(spend).toHaveValue("10");
  await expect(editor.getByRole("button", { name: "Reset to defaults" })).toBeDisabled();
  await capture(page.locator("main.residents-page"), "06-reset-to-defaults");
  await capture(loopCard, "06b-spend-cap-marker-cleared");
  await expect.poll(() => liveCopilotRuns(daemon).map((run) => run.profile_revision), { timeout: 60_000 }).toEqual([3]);

  // The restarted runs' tasks are done, and they stay out of sight once their runs have ended:
  // the mark is the task's own, not the live run's.
  const ended = withDaemonDb(daemon, (db) => db.prepare(
    "SELECT task_id FROM resident_runs WHERE profile_id = ? AND ended_at IS NOT NULL",
  ).all(PROFILE_ID)) as Array<{ task_id: string }>;
  expect(ended.length).toBeGreaterThanOrEqual(2);
  const allTasks = await api<Array<{ id: string; status: string; systemResident?: boolean }>>(daemon, "/api/tasks");
  for (const { task_id } of ended) {
    expect(allTasks.find((task) => task.id === task_id)).toMatchObject({ status: "done", systemResident: true });
  }
  await setPlacement(page, daemon, "fleet");
  await expect(page.locator(".board-col", { hasText: "Copilot" })).toHaveCount(0);
  await expect(page.locator("header.topbar .pulse")).toContainText("0sessions");
  await expect(page.getByText("no sessions open", { exact: true })).toBeVisible();
  await expect(page.getByRole("list", { name: "Did not start" })).toHaveCount(0);
  await capture(page, "07-board-after-restarts");
});

test("the status line recovers from a failed read and moves on from a passed retry time to the reason relaunching stopped, with no reload", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await startCopilot(daemon);
  // A failed launch creates no run, so nothing in the run list changes: the editor reads the
  // status again once the retry is due. The daemon's answers are scripted here so the failure
  // sequence needs no failing agent.
  const stopped = "Copilot stopped relaunching after 3 failed attempts in a row. The last: the launch failed.";
  // The first read fails outright: the editor tries again rather than giving up on the status.
  let reads = 0;
  await page.route(`${daemon.baseURL}/api/copilot/status`, async (route) => {
    reads += 1;
    if (reads === 1) {
      await route.fulfill({ status: 503, json: { error: "Copilot supervision is unavailable" } });
      return;
    }
    const base = { profileId: PROFILE_ID, enabled: true, runId: null, stoppedAt: null, waitingForIdle: null };
    await route.fulfill({
      json: reads === 2
        ? { ...base, failures: 2, stoppedReason: null, nextAttemptAt: Date.now() + 1_000 }
        : { ...base, failures: 3, stoppedReason: stopped, nextAttemptAt: null },
    });
  });
  await page.goto(`${daemon.baseURL}/#/residents/${encodeURIComponent(PROFILE_ID)}`);
  const editor = copilotEditor(page);
  await expect(editor.getByRole("status").filter({ hasText: stopped })).toBeVisible({ timeout: 30_000 });
  expect(reads).toBeGreaterThanOrEqual(3);
});
