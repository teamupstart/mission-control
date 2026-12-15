import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { SESSION_SETTINGS_ACCESS } from "../../src/shared/session-settings-metadata.ts";
import type { SettingsErrorCode } from "../../src/shared/settings-mcp.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { api, connect } from "../fixtures/session-control.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";

async function capture(target: Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const directory = artifactsDir("residents-settings");
  mkdirSync(directory, { recursive: true });
  await target.page().mouse.move(0, 0);
  await target.screenshot({ path: `${directory}${name}.png` });
}

type LiveSession = Parameters<typeof connect>[1];

async function launchedResident(daemon: DaemonHandle): Promise<LiveSession> {
  let resident: LiveSession | undefined;
  await expect.poll(async () => {
    const sessions: LiveSession[] = await api(daemon, "/api/sessions");
    resident = sessions.find(s => s.task?.kind === "resident" && s.state === "idle" && s.agentSessionId);
    return !!resident;
  }, { timeout: 30_000 }).toBe(true);
  return resident!;
}

async function callSettings(client: Awaited<ReturnType<typeof connect>>, args: Record<string, unknown>, error?: SettingsErrorCode) {
  const result = await client.callTool({ name: "mission_settings", arguments: args });
  const [part] = result.content as Array<{ text: string }>;
  expect(Boolean(result.isError), part?.text).toBe(Boolean(error));
  const response = JSON.parse(part.text);
  if (error) expect(response).toMatchObject({ ok: false, error });
  return response;
}

async function liveWake(page: Page, daemon: DaemonHandle, name: string) {
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: /^Residents - 1 live$/ }).click();
  const dock = page.getByRole("dialog", { name: "Residents", exact: true });
  const live = dock.getByRole("listitem").filter({ hasText: name });
  const wake = live.getByLabel("Resident loop status").locator(".resident-loop-tag").filter({ hasText: /^next in / });
  return { dock, wake };
}

test("a resident and the dashboard edit the same live loop schedule", async ({ dashboard: page, browser, daemon }) => {
  withDaemonDb(daemon, db => db.prepare("INSERT INTO app_config (key, value) VALUES (?, ?)").run(
    SESSION_SETTINGS_ACCESS.key, JSON.stringify(true),
  ));
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "resident-loop-settings", enabled: true }, "PUT");
  const name = "Office Hours Fixture";
  const profile = await api(daemon, "/api/residents/profiles", {
    settings: {
      identity: { name },
      persona: { personaId: "builtin:code-risk-reviewer" },
      workspace: { defaultRepoRoot: daemon.repo },
      execution: { model: "claude-fable-5" },
      loop: { enabled: true, delaySeconds: 300 },
      schedule: { enabled: false, days: [1, 2, 3, 4, 5], start: "22:00", end: "06:00", timeZone: "UTC" },
    },
  });
  const path = `/api/residents/profiles/${profile.id}`;
  await api(daemon, `${path}/launch`, { repoRoot: daemon.repo, requestId: "loop-settings-fixture" });

  const resident = await launchedResident(daemon);
  const client = await connect(daemon, resident);
  const fleet = await browser.newPage();
  try {
    await page.goto(`${daemon.baseURL}/#/residents`);
    await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button", { name }).click();
    const editor = page.getByRole("region", { name: `Resident profile ${name}` });
    await expect(editor).toContainText("Active hours and wake cadence apply on save.");
    const cadence = editor.getByRole("spinbutton", { name: "Wake cadence (seconds)" });
    await expect(cadence).toHaveValue("300");

    const { dock, wake } = await liveWake(fleet, daemon, name);
    await expect(wake).toHaveText("next in 5m");
    const before = await wake.innerText();
    await capture(dock, "01-wake-before");

    const key = `residents.${profile.id}.loopSchedule`;
    expect(await callSettings(client, { operation: "find", query: name })).toMatchObject({
      matches: [{ key, access: "read-write" }],
    });
    const { value, version } = await callSettings(client, { operation: "get", key });
    expect(value.delaySeconds).toBe(300);
    expect(value).toMatchObject({ start: "22:00", end: "06:00" });
    await callSettings(client, { operation: "set", key, expectedVersion: version, value: {
      ...value, delaySeconds: 14_400,
    } }, "invalid_value");
    expect(await callSettings(client, { operation: "get", key })).toMatchObject({ value, version });
    await expect(cadence).toHaveValue("300");
    console.log("MCP rejected the legacy overnight window in a cadence-only write and kept its value and version");
    expect(await callSettings(client, { operation: "set", key, expectedVersion: version, value: {
      ...value, enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "00:00",
      timeZone: "UTC", delaySeconds: 14_400,
    } })).toMatchObject({ value: { delaySeconds: 14_400 } });

    await expect(wake).toHaveText("next in 240m");
    console.log(`Same live resident: ${before} before MCP set, ${await wake.innerText()} after MCP set`);
    await capture(dock, "02-wake-after");
    await expect(cadence).toHaveValue("14400");
    const hours = editor.getByRole("region", { name: "Active hours", exact: true });
    await expect(hours.getByLabel("Wakes at")).toHaveValue("00:00");
    await expect(hours.getByLabel("Sleeps at")).toHaveValue("00:00");
    await expect(hours.getByRole("combobox", { name: "Time zone" })).toHaveValue("UTC");
    for (const day of ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]) {
      await expect(hours.getByRole("button", { name: day })).toHaveAttribute("aria-pressed", "true");
    }
    await capture(hours, "03-editor-after");

    await api(daemon, "/api/feature-flags", { kind: "flag", id: "resident-loop-settings", enabled: false }, "PUT");
    await expect(editor).toContainText("Edits apply at the next launch.");
    await cadence.fill("7200");
    const saved = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "PATCH" && r.ok());
    await editor.getByRole("button", { name: /^Save$/ }).click();
    await saved;
    await expect(wake).toHaveText("next in 240m");
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "resident-loop-settings", enabled: true }, "PUT");
    await expect(editor).toContainText("Active hours and wake cadence apply on save.");
    const updated = await callSettings(client, { operation: "get", key });
    expect(updated.value).toMatchObject({ delaySeconds: 7200, timeZone: "UTC" });
    expect(updated.version).not.toBe(version);
    await expect(wake).toHaveText("next in 240m");
    await capture(dock, "07-wake-before-reapplying");
    expect(await callSettings(client, {
      operation: "set", key, expectedVersion: updated.version, value: updated.value,
    })).toMatchObject({ value: updated.value });
    await expect(wake).toHaveText("next in 120m");
    await capture(dock, "04-wake-after-dashboard");
    const sessions: LiveSession[] = await api(daemon, "/api/sessions");
    expect(sessions.filter(s => s.task?.kind === "resident").map(s => s.id)).toEqual([resident.id]);
    console.log("Dashboard save read back as 7200 seconds. After re-enabling the preview, setting the saved value changed the same resident's wake from 240m to 120m.");
  } finally {
    await Promise.all([client.close(), fleet.close()]);
  }
});

test("a built-in resident saves its own schedule and keeps its live session", async ({ dashboard: page, daemon }) => {
  withDaemonDb(daemon, db => db.prepare("INSERT INTO app_config (key, value) VALUES (?, ?)").run(
    SESSION_SETTINGS_ACCESS.key, JSON.stringify(true),
  ));
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "resident-loop-settings", enabled: true }, "PUT");
  const id = "builtin:agent-shepherd";
  const key = `residents.${id}.loopSchedule`;
  await api(daemon, `/api/residents/profiles/${encodeURIComponent(id)}/launch`, {
    repoRoot: daemon.repo, requestId: "builtin-loop-settings-fixture",
  });

  const resident = await launchedResident(daemon);
  const client = await connect(daemon, resident);
  try {
    await page.goto(`${daemon.baseURL}/#/residents`);
    await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button", { name: /Agent Shepherd/ }).click();
    const editor = page.getByRole("region", { name: "Resident profile Agent Shepherd" });
    await expect(editor).toContainText("A running resident can update its own active hours and wake cadence through mission_settings.");
    const cadence = editor.getByRole("spinbutton", { name: "Wake cadence (seconds)" });
    await expect(cadence).toHaveValue("300");
    expect(await callSettings(client, { operation: "find", query: "Agent Shepherd" })).toMatchObject({
      matches: [{ key, access: "read-write" }],
    });
    const { value, version } = await callSettings(client, { operation: "get", key });
    const schedule = { ...value, enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "00:00", timeZone: "UTC", delaySeconds: 3600 };
    expect(await callSettings(client, { operation: "set", key, expectedVersion: version, value: schedule })).toMatchObject({ value: schedule });

    await expect(editor).toContainText("Built-in · revision 2");
    await expect(cadence).toHaveValue("3600");
    await expect(editor.getByLabel("Profile instructions")).toBeDisabled();
    await expect(editor.getByRole("button", { name: /^Save$/ })).toHaveCount(0);
    await capture(editor.getByRole("region", { name: "Loop and guardrails", exact: true }), "05-builtin-schedule");
    const recorded = withDaemonDb(daemon, db => db.prepare(
      "SELECT revision, settings_json FROM resident_profile_revisions WHERE profile_id = ? ORDER BY revision",
    ).all(id));
    expect(recorded.map(row => row.revision)).toEqual([1, 2]);
    const [original, updated] = recorded.map(row => JSON.parse(String(row.settings_json)));
    const { delaySeconds, ...hours } = schedule;
    expect(updated).toEqual({ ...original, schedule: hours, loop: { ...original.loop, delaySeconds } });
    const { dock, wake } = await liveWake(page, daemon, "Agent Shepherd");
    await expect(wake).toHaveText("next in 60m");
    await capture(dock, "06-builtin-wake");
    const sessions: LiveSession[] = await api(daemon, "/api/sessions");
    expect(sessions.filter(s => s.task?.kind === "resident").map(s => s.id)).toEqual([resident.id]);
    console.log("Built-in self-edit saved revision 2 with only the schedule and cadence changed, in the same resident session");
  } finally {
    await client.close();
  }
});
