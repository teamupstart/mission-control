import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";

// Resident model fallback (`resident-model-fallback`, docs/residents.md#model-fallback-preview).
// A Claude resident whose turn ends at its usage limit moves to its Codex fallback: a new run on
// the same revision, the fallback chip on its surfaces, and the message the exhausted turn never
// answered sent again to the new conversation. Both agents are the e2e fakes; no tokens are spent.

const EVIDENCE = artifactsDir("resident-model-fallback");
const NAME = "Fallback Groomer";
const CHIP = "On fallback: GPT-5.6 Terra, Claude Code usage limit";
const USAGE_LIMIT_TURN = "E2E_CLAUDE_USAGE_LIMIT";

type Run = { id: string; task_id: string; execution_slot: string; fallback_reason: string | null; ended_at: number | null };

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

function runs(daemon: DaemonHandle): Run[] {
  return withDaemonDb(daemon, (db) => db.prepare(
    "SELECT id, task_id, execution_slot, fallback_reason, ended_at FROM resident_runs WHERE launch_state = 'launched' ORDER BY created_at",
  ).all() as Run[]);
}

async function capture(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED ${join(EVIDENCE, `${name}.png`)}`);
}

async function openResident(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  const dock = page.getByRole("dialog", { name: "Residents", exact: true });
  await expect(dock.getByRole("button", { name: `Open ${NAME}`, exact: true })).toBeEnabled({ timeout: 30_000 });
  await dock.getByRole("button", { name: `Open ${NAME}`, exact: true }).click();
}

// Model a native Claude workspace sandbox compatible with the Codex fallback.
test.use({ daemonEnv: { MC_E2E_RESIDENT_WORKSPACE: "1" } });

test("a Claude resident with a weekly limit reported only in the assistant error continues on Codex and answers the message", async ({ daemon, dashboard: page }) => {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "resident-model-fallback", enabled: true }, "PUT");
  // A resident Codex launch reads its model's context window from the native catalog.
  mkdirSync(join(daemon.home, ".codex"), { recursive: true });
  writeFileSync(join(daemon.home, ".codex/models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-5.6-terra", context_window: 272_000, effective_context_window_percent: 95 },
  ] }));
  // The editor's collapsed Advanced row (layout B) names the fallback.
  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button", { name: "New" }).click();
  const editor = page.getByRole("region", { name: "New resident profile" });
  await editor.getByLabel("Name").fill(NAME);
  await editor.getByRole("combobox", { name: "Persona" }).selectOption({ label: "Code Risk Reviewer · built-in" });
  await editor.getByLabel("Default repository").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await editor.getByRole("radio", { name: "Pinned at launch" }).check();
  const execution = editor.getByRole("region", { name: "Harness, model and effort", exact: true });
  const advanced = execution.locator("summary").filter({ hasText: "Advanced: model fallback" });
  await expect(advanced).toContainText("· Off");
  await expect(execution.getByRole("checkbox", { name: "Use a fallback" })).toBeHidden();
  await advanced.click();
  await execution.getByRole("checkbox", { name: "Use a fallback" }).check();
  await expect(execution.getByRole("combobox", { name: "Fallback harness" })).toHaveValue("codex");
  await execution.getByRole("combobox", { name: "Fallback model" }).selectOption("gpt-5.6-terra");
  await execution.getByRole("combobox", { name: "Fallback effort" }).selectOption("medium");
  await expect(execution.getByRole("checkbox", { name: "Claude Code is missing or signed out at launch" })).toBeChecked();
  await expect(execution.getByRole("checkbox", { name: /^Claude Code reports its usage limit during a run/ })).toBeChecked();
  await expect(advanced).toContainText("· Codex · GPT-5.6 Terra");
  await execution.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await capture(page, "editor-advanced-fallback");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("region", { name: `Resident profile ${NAME}` })).toContainText("Revision 1");
  const profile = (await api<ResidentProfile[]>(daemon, "/api/residents/profiles")).find((candidate) => candidate.name === NAME)!;
  expect(profile.settings.execution.fallback).toEqual({
    agent: "codex", model: "gpt-5.6-terra", effort: "medium",
    triggers: ["harness-unavailable", "provider-exhausted"], returnPolicy: "next-wake",
  });
  await api(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "fallback-e2e" });
  await expect.poll(() => runs(daemon).map((run) => run.execution_slot), { timeout: 30_000 }).toEqual(["primary"]);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await openResident(page);
  const detail = page.locator(".console-detail");
  const band = page.getByRole("group", { name: `Resident ${NAME}` });
  await expect(band).toBeVisible();
  await expect(band.getByRole("status").filter({ hasText: /^On fallback/ })).toHaveCount(0);

  const reply = detail.getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled({ timeout: 30_000 });
  await reply.fill(USAGE_LIMIT_TURN);
  await reply.press("Enter");

  // The exhausted turn ends the primary run and launches the same revision on Codex.
  await expect.poll(() => runs(daemon).map((run) => [run.execution_slot, run.fallback_reason, run.ended_at !== null]), { timeout: 60_000 })
    .toEqual([["primary", null, true], ["fallback", "Claude Code usage limit", false]]);

  // The dock card wears the chip, and the new conversation answers the message the exhausted
  // turn never did.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  const dock = page.getByRole("dialog", { name: "Residents", exact: true });
  await expect(dock.getByText(CHIP, { exact: true })).toBeVisible({ timeout: 30_000 });
  await capture(page, "dock-fallback-chip");
  await expect(dock.getByRole("button", { name: `Open ${NAME}`, exact: true })).toBeEnabled({ timeout: 30_000 });
  await dock.getByRole("button", { name: `Open ${NAME}`, exact: true }).click();

  await expect(band.getByText(CHIP, { exact: true })).toBeVisible();
  await expect(detail.locator(".turn").getByText(`Mock reply to: ${USAGE_LIMIT_TURN}`)).toBeVisible({ timeout: 60_000 });
  const sessions = await api<Array<{ agent: string; task: { id: string } | null }>>(daemon, "/api/sessions");
  const fallbackRun = runs(daemon).find((run) => run.execution_slot === "fallback")!;
  expect(sessions.find((session) => session.task?.id === fallbackRun.task_id)?.agent).toBe("codex");
  await capture(page, "console-fallback-answered");

  // The replaced task is complete, so the board keeps one card for the resident.
  const primaryRun = runs(daemon).find((run) => run.execution_slot === "primary")!;
  await expect.poll(() => withDaemonDb(daemon, (db) => (db.prepare("SELECT status FROM tasks WHERE id = ?").get(primaryRun.task_id) as { status: string }).status), { timeout: 30_000 })
    .toBe("done");
});
