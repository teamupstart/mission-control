import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { COPILOT_PROFILE_ID, copilotRegion, daemonApi, evidence } from "../fixtures/copilot.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";
import { tempDir } from "../../test/temp-root.mjs";

// Copilot is a `default-on` flag: an installation that never chose runs it, and an explicit off
// stays off. Where no harness can run it, it pauses with the reason and launches nothing, instead
// of failing a launch on every daemon start. The fake Claude Agent SDK answers every turn, so no
// model tokens are spent.

const capture = evidence("copilot-default-on");

// What an untouched install gets: no flag stored, as the shipped defaults leave it.
test.use({ shippedFlagDefaults: true });

interface CopilotStatus { enabled: boolean; runId: string | null; failures: number; stoppedReason: string | null; unavailableReason: string | null }

const copilotRuns = (daemon: DaemonHandle) => withDaemonDb(daemon, (db) => db.prepare(
  "SELECT id, launch_state, ended_at FROM resident_runs WHERE profile_id = ?",
).all(COPILOT_PROFILE_ID)) as Array<{ id: string; launch_state: string; ended_at: number | null }>;

test("an untouched install starts Copilot with no flag set, and an explicit off removes it", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const flags = await daemonApi<{ config: { overrides: Record<string, boolean> } }>(daemon, "/api/feature-flags");
  expect(flags.config.overrides).not.toHaveProperty("copilot");
  // The supervisor launched it at daemon start, with nobody asking.
  await expect.poll(async () => (await daemonApi<CopilotStatus>(daemon, "/api/copilot/status")).runId, { timeout: 60_000 }).not.toBeNull();
  await page.goto(`${daemon.baseURL}/#/fleet`);
  const tab = page.getByRole("button", { name: "Open Copilot", exact: true });
  await expect(tab).toBeVisible();
  await capture(page, "untouched-install");
  // The first-run note says what it spends before anyone asks, from the shipped profile's own
  // values: Daily wake on and a $10 cap.
  await tab.click();
  await expect(copilotRegion(page).getByText(
    "Copilot reads Mission Control's own records, never the content of your sessions. It starts with Mission Control and checks in once a day, within a $10 cap per rolling 24 hours.",
    { exact: true },
  )).toBeVisible({ timeout: 30_000 });
  await capture(page, "untouched-install-greeting");

  await daemonApi(daemon, "/api/feature-flags", { kind: "flag", id: "copilot", enabled: false }, "PUT");
  await expect(tab).toHaveCount(0);
  await expect.poll(async () => (await daemonApi<CopilotStatus>(daemon, "/api/copilot/status")).enabled).toBe(false);
  // The ended run is not relaunched while the off stands.
  await expect.poll(() => copilotRuns(daemon).filter((run) => run.ended_at === null).length, { timeout: 30_000 }).toBe(0);
});

test.describe("on a machine with neither Claude Code nor Codex", () => {
  test.use({ daemonEnv: { MISSION_CLAUDE_BIN: "/nonexistent/claude", MISSION_CODEX_BIN: "/nonexistent/codex" } });

  test("Copilot pauses with the reason and a way to Setup, and launches nothing", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await expect.poll(async () => (await daemonApi<CopilotStatus>(daemon, "/api/copilot/status")).unavailableReason, { timeout: 30_000 })
      .toMatch(/Claude Code not installed/);
    const status = await daemonApi<CopilotStatus>(daemon, "/api/copilot/status");
    expect([status.enabled, status.runId, status.failures, status.stoppedReason]).toEqual([true, null, 0, null]);
    // Nothing was launched: no run, no task, no failed launch to retry.
    expect(copilotRuns(daemon)).toEqual([]);
    expect(await daemonApi<unknown[]>(daemon, "/api/tasks")).toEqual([]);

    await page.goto(`${daemon.baseURL}/#/fleet`);
    const tab = page.getByRole("button", { name: "Open Copilot", exact: true });
    await expect(tab).toContainText("Paused");
    await capture(page, "no-agent-tab");
    await tab.click();
    const console = copilotRegion(page);
    await expect(console.getByText("Copilot is paused", { exact: true })).toBeVisible();
    await expect(console).toContainText("It cannot start: Claude Code not installed");
    await expect(console).not.toContainText("ready in a moment");
    await expect(console.getByRole("link", { name: "Settings > Setup" })).toHaveAttribute("href", "#/settings/setup");
    await capture(page, "no-agent-console");

    // Try again checks again, and still launches nothing while no harness can run it.
    await console.getByRole("button", { name: "Try again" }).click();
    await expect(console.getByText("Copilot is paused", { exact: true })).toBeVisible();
    expect(copilotRuns(daemon)).toEqual([]);
    expect(daemon.readLog()).not.toMatch(/\[copilot\] (launch attempt|Copilot stopped relaunching)/);

    // Residents > Copilot names the same pause.
    await expectResidentsPaused(page, daemon, "Claude Code not installed, and its fallback Codex not installed");
    await capture(page, "no-agent-residents");
  });
});

/** Residents > Copilot reads the supervisor's pause with its reason. */
async function expectResidentsPaused(page: Page, daemon: DaemonHandle, reason: string): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/residents/${encodeURIComponent(COPILOT_PROFILE_ID)}`);
  const editor = page.getByRole("region", { name: "Resident profile Copilot" });
  await expect(editor.getByText(
    `Paused: ${reason}. Copilot checks again every 15 minutes and whenever Setup checks this machine.`,
    { exact: true },
  )).toBeVisible();
}

test.describe("on a machine where Claude Code and Codex are both installed and both signed out, with the model fallback on", () => {
  // Both markers are in place before the daemon starts: `claude auth status` reports a lapsed
  // login and `codex login status` answers "Not logged in".
  const records = tempDir("mc-e2e-copilot-both-signed-out-");
  mkdirSync(records, { recursive: true });
  writeFileSync(join(records, "claude-login-expired"), "");
  writeFileSync(join(records, "codex-logged-out"), "");
  test.use({ daemonEnv: { MC_E2E_RECORD_DIR: records } });

  test("with resident-model-fallback on, Copilot checks Codex too, pauses with both reasons, and launches nothing", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    const status = () => daemonApi<CopilotStatus>(daemon, "/api/copilot/status");
    // Both providers are checked on a fresh install. A stored off narrows the check to Claude.
    await expect.poll(async () => (await status()).unavailableReason, { timeout: 30_000 })
      .toBe("Claude Code not signed in, and its fallback Codex not signed in");
    await daemonApi(daemon, "/api/feature-flags", { kind: "flag", id: "resident-model-fallback", enabled: false }, "PUT");
    await expect.poll(async () => (await status()).unavailableReason, { timeout: 30_000 }).toBe("Claude Code not signed in");
    // Switching the fallback on re-checks at once, now asking Codex as well.
    await daemonApi(daemon, "/api/feature-flags", { kind: "flag", id: "resident-model-fallback", enabled: true }, "PUT");
    await expect.poll(async () => (await status()).unavailableReason, { timeout: 30_000 })
      .toBe("Claude Code not signed in, and its fallback Codex not signed in");
    const paused = await status();
    expect([paused.enabled, paused.runId, paused.failures, paused.stoppedReason]).toEqual([true, null, 0, null]);
    expect(copilotRuns(daemon)).toEqual([]);
    expect(await daemonApi<unknown[]>(daemon, "/api/tasks")).toEqual([]);

    await page.goto(`${daemon.baseURL}/#/fleet`);
    const tab = page.getByRole("button", { name: "Open Copilot", exact: true });
    await expect(tab).toContainText("Paused");
    await tab.click();
    const console = copilotRegion(page);
    await expect(console.getByText("Copilot is paused", { exact: true })).toBeVisible();
    await expect(console).toContainText("It cannot start: Claude Code not signed in, and its fallback Codex not signed in");
    await expect(console.getByRole("link", { name: "Settings > Setup" })).toHaveAttribute("href", "#/settings/setup");
    await capture(page, "both-signed-out-fallback-console");

    // Try again checks both again and still launches nothing.
    await console.getByRole("button", { name: "Try again" }).click();
    await expect(console.getByText("Copilot is paused", { exact: true })).toBeVisible();
    expect(copilotRuns(daemon)).toEqual([]);
    expect(daemon.readLog()).not.toMatch(/\[copilot\] (launch attempt|Copilot stopped relaunching)/);

    await expectResidentsPaused(page, daemon, "Claude Code not signed in, and its fallback Codex not signed in");
    await capture(page, "both-signed-out-fallback-residents");
  });
});

test.describe("on a machine where Claude Code and Codex are installed but Claude Code is signed out", () => {
  // The fake agents read this record dir. Its `claude-login-expired` marker makes `claude auth
  // status` report a login past its time limit, and it is in place before the daemon starts, so
  // Copilot's very first launch check finds Claude Code signed out. Codex stays installed; the
  // explicit off must be in place before the first launch check can choose Codex.
  const records = tempDir("mc-e2e-copilot-signed-out-");
  mkdirSync(records, { recursive: true });
  writeFileSync(join(records, "claude-login-expired"), "");
  test.use({ daemonEnv: {
    MC_E2E_RECORD_DIR: records,
    MISSION_FEATURE_FLAGS_SEED: JSON.stringify({ overrides: { "resident-model-fallback": false } }),
  } });

  test("Copilot pauses with \"not signed in\", and launches no run, task or failed launch", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await expect.poll(async () => (await daemonApi<CopilotStatus>(daemon, "/api/copilot/status")).unavailableReason, { timeout: 30_000 })
      .toBe("Claude Code not signed in");
    const status = await daemonApi<CopilotStatus>(daemon, "/api/copilot/status");
    expect([status.enabled, status.runId, status.failures, status.stoppedReason]).toEqual([true, null, 0, null]);
    expect(copilotRuns(daemon)).toEqual([]);
    expect(await daemonApi<unknown[]>(daemon, "/api/tasks")).toEqual([]);

    await page.goto(`${daemon.baseURL}/#/fleet`);
    const tab = page.getByRole("button", { name: "Open Copilot", exact: true });
    await expect(tab).toContainText("Paused");
    await tab.click();
    const console = copilotRegion(page);
    await expect(console.getByText("Copilot is paused", { exact: true })).toBeVisible();
    await expect(console).toContainText("It cannot start: Claude Code not signed in");
    await expect(console.getByRole("link", { name: "Settings > Setup" })).toHaveAttribute("href", "#/settings/setup");
    await capture(page, "signed-out-console");
    expect(copilotRuns(daemon)).toEqual([]);
    expect(daemon.readLog()).not.toMatch(/\[copilot\] (launch attempt|Copilot stopped relaunching)/);
  });
});
