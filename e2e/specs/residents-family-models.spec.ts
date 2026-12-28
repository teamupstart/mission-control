import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Locator } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";

// Resident Claude family-latest models: built-ins default to `sonnet`, the UI shows that family
// choices follow the latest release, launches resolve to Sonnet 5.6 today and automatically pick
// up Sonnet 5.7 when released with no code change or operator action, while pinned versions stay
// pinned and existing installs upgrade built-ins cleanly.

const EVIDENCE = artifactsDir("residents-family-models");

async function capture(target: Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.page().mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  // oxlint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/residents-family-models/${name}.png`);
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

test("Resident family choices show latest in the UI, pick up newer Claude releases automatically, and keep pinned versions pinned", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1500, height: 1100 });
  await page.goto(`${daemon.baseURL}/#/residents`);

  const rail = page.getByRole("complementary", { name: "Resident profiles" });
  const shepherdRow = rail.getByRole("button").filter({ hasText: "Agent Shepherd" }).filter({ hasText: "built-in" });
  await expect(shepherdRow).toContainText("Claude Code · Sonnet (latest)");
  await shepherdRow.click();

  const editor = page.getByRole("region", { name: "Resident profile Agent Shepherd" });
  const modelSelect = editor.getByRole("combobox", { name: "Model", exact: true });
  await expect(modelSelect).toHaveValue("sonnet");
  await expect(modelSelect.locator("option:checked")).toHaveText(/Sonnet \(latest\) - follows latest Sonnet/);
  for (const [value, label] of [
    ["fable", /Fable \(latest\) - follows latest Fable/],
    ["opus", /Opus \(latest\) - follows latest Opus/],
    ["sonnet", /Sonnet \(latest\) - follows latest Sonnet/],
    ["haiku", /Haiku \(latest\) - follows latest Haiku/],
  ] as const) {
    await expect(modelSelect.locator(`option[value="${value}"]`)).toHaveText(label);
  }
  await capture(editor.locator(".resident-editor-card-execution"), "01-builtin-family-model");
  await capture(page.locator("main.residents-page"), "02-residents-page-family-latest");

  // Launch Sidekick (on `sonnet`): resolves to Sonnet 5.6 today.
  await api(daemon, "/api/residents/profiles/builtin%3Asidekick/launch", {
    repoRoot: null,
    requestId: "sidekick-sonnet-5-6",
  });
  await expect
    .poll(async () => {
      const sessions = await api<Array<{ task?: { title?: string }; meta?: { modelId?: string | null; model?: string | null } }>>(daemon, "/api/sessions");
      const found = sessions.find((s) => s.task?.title === "Sidekick");
      return found?.meta?.modelId ?? null;
    }, { timeout: 20_000 })
    .toBe("claude-sonnet-5-6");

  // Simulate Sonnet 5.7 releasing on Claude Code with zero Mission Control code change or operator action.
  writeFileSync(
    join(daemon.recordDir, "claude-family-models.json"),
    JSON.stringify({ sonnet: "claude-sonnet-5-7", opus: "claude-opus-5-7", haiku: "claude-haiku-5-6", fable: "claude-fable-5-2" }),
  );
  // Refresh the catalog so the picker hint reflects the newly released Sonnet 5.7 too.
  await api(daemon, "/api/harnesses/models?refresh=1");
  await page.reload();
  await expect(modelSelect.locator("option:checked")).toHaveText("Sonnet (latest) - follows latest Sonnet (currently Sonnet 5.7)");
  await capture(editor.locator(".resident-editor-card-execution"), "03-family-model-follows-5-7");

  // Launch Agent Shepherd (on `sonnet`): picks up claude-sonnet-5-7 automatically.
  await api(daemon, "/api/residents/profiles/builtin%3Aagent-shepherd/launch", {
    repoRoot: null,
    requestId: "shepherd-sonnet-5-7",
  });
  await expect
    .poll(async () => {
      const sessions = await api<Array<{ task?: { title?: string }; meta?: { modelId?: string | null } }>>(daemon, "/api/sessions");
      const found = sessions.find((s) => s.task?.title === "Agent Shepherd");
      return found?.meta?.modelId ?? null;
    }, { timeout: 20_000 })
    .toBe("claude-sonnet-5-7");

  // An operator profile pinning an exact version stays pinned even after 5.7 is available.
  const created = await api<{ id: string }>(daemon, "/api/residents/profiles", {
    settings: {
      identity: { name: "Pinned Sonnet 5.5" },
      instructions: { markdown: "Stay pinned to Sonnet 5.5." },
      execution: { agent: "claude", model: "claude-sonnet-5-5", effort: "high" },
    },
  });
  await api(daemon, `/api/residents/profiles/${encodeURIComponent(created.id)}/launch`, {
    repoRoot: null,
    requestId: "pinned-sonnet-5-5",
  });
  await expect
    .poll(async () => {
      const sessions = await api<Array<{ task?: { title?: string }; meta?: { modelId?: string | null } }>>(daemon, "/api/sessions");
      const found = sessions.find((s) => s.task?.title === "Pinned Sonnet 5.5");
      return found?.meta?.modelId ?? null;
    }, { timeout: 20_000 })
    .toBe("claude-sonnet-5-5");

  // Existing install upgrade: rewrite Agent Shepherd's current revision to legacy claude-sonnet-5-5
  // and restart the daemon; reconciliation upgrades it back to `sonnet` while keeping Pinned Sonnet 5.5 pinned.
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    db.prepare(
      `UPDATE resident_profile_revisions
          SET settings_json = json_set(settings_json, '$.execution.model', 'claude-sonnet-5-5')
        WHERE profile_id = 'builtin:agent-shepherd'`,
    ).run();
  });
  await daemon.restart();
  const rawProfiles = await api<
    Array<{ id: string; revision: number; settings: { execution: { model: string | null } } }> |
    { profiles: Array<{ id: string; revision: number; settings: { execution: { model: string | null } } }> }
  >(daemon, "/api/residents/profiles");
  const profiles = Array.isArray(rawProfiles) ? rawProfiles : rawProfiles.profiles;
  const upgradedShepherd = profiles.find((p) => p.id === "builtin:agent-shepherd");
  const pinnedProfile = profiles.find((p) => p.id === created.id);
  expect(upgradedShepherd?.settings.execution.model).toBe("sonnet");
  expect(upgradedShepherd?.revision).toBe(2);
  expect(pinnedProfile?.settings.execution.model).toBe("claude-sonnet-5-5");
});
