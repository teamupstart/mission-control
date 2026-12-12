import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";

// Issue #1841. The fake Codex records a `turn_context` per turn, so the resident's model reads
// back from its rollout the way a real one does; ordinary turns write no `token_count`.
test.use({ daemonEnv: { MC_E2E_CODEX_EFFORT: "medium" } });

const UNMEASURED = "Context cannot be measured. Resume after the context reading is available.";
type Run = { id: string; iteration: number; loop_state: string; pause_reason: string | null };

async function request<T>(daemon: DaemonHandle, path: string, body?: unknown, method = "POST"): Promise<T> {
  const response = await fetch(daemon.baseURL + path, body === undefined && method === "GET" ? {} : {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json() as Promise<T>;
}
function live(daemon: DaemonHandle): Run | undefined {
  return withDaemonDb(daemon, db => db.prepare("SELECT * FROM resident_runs WHERE ended_at IS NULL AND launch_state = 'launched'").get() as Run | undefined);
}
function delivered(daemon: DaemonHandle): unknown[] {
  return withDaemonDb(daemon, db => db.prepare("SELECT seq, delivery FROM resident_iterations ORDER BY seq").all());
}
async function capture(page: Page, name: string) {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const dir = artifactsDir("residents-codex-context"); mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: `${dir}${name}.png` });
}

test("Resume restarts a Codex resident whose newest token_count is outside the rollout's 128 KiB tail", async ({ daemon, dashboard: page }) => {
  // A resident Codex launch needs its model's context window from the native catalog.
  mkdirSync(join(daemon.home, ".codex"), { recursive: true });
  writeFileSync(join(daemon.home, ".codex/models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-6.1-sol", context_window: 272_000, effective_context_window_percent: 95 },
  ] }));
  const personas = await request<Array<{ id: string; name: string }>>(daemon, "/api/personas", undefined, "GET");
  const profile = await request<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: "Codex context" }, persona: { personaId: personas.find(p => p.name === "Code Risk Reviewer")!.id },
    execution: { agent: "codex", model: "gpt-6.1-sol" },
    loop: { enabled: true, delaySeconds: 1, minDelaySeconds: 1, iterationCap: 2, spendCapUsd: null },
  } });
  await request(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "codex-context" });
  // Iteration 1 wrote no reading at all, so the next wake pauses for real.
  await expect.poll(() => live(daemon)?.pause_reason, { timeout: 60_000 }).toBe(UNMEASURED);
  expect(live(daemon)?.iteration).toBe(1);
  expect(delivered(daemon)).toEqual([{ seq: 1, delivery: "sent" }]);

  // The issue's rollout: a populated reading, then an iteration of large list payloads that
  // pushes every token_count out of the tail. Nothing writes a newer one before Resume.
  const sessions = await request<Array<{ agent: string; transcriptPath: string | null }>>(daemon, "/api/sessions", undefined, "GET");
  const rollout = sessions.find(s => s.agent === "codex" && s.transcriptPath)?.transcriptPath;
  expect(rollout, "the resident's Codex session reports its rollout").toBeTruthy();
  const record = (payload: unknown) => JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload }) + "\n";
  appendFileSync(rollout!, record({ type: "token_count", info: {
    last_token_usage: { total_tokens: 95_200 }, model_context_window: 272_000,
  } }));
  const readingEnd = statSync(rollout!).size;
  for (const kb of [46, 66, 40]) appendFileSync(rollout!, record({ type: "item_completed", text: "r".repeat(kb * 1024) }));
  expect(statSync(rollout!).size - readingEnd).toBeGreaterThan(128 * 1024);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  await page.getByRole("dialog", { name: "Residents", exact: true }).getByRole("button", { name: `Open ${profile.name}` }).click();
  const host = page.getByRole("group", { name: `Resident ${profile.name}` });
  await expect(host).toContainText(UNMEASURED);
  await capture(page, "paused-before-resume");
  await host.getByRole("button", { name: "Resume", exact: true }).click();

  // The wake goes out: a re-pause on the same reason would leave iteration 1 the only one sent.
  await expect.poll(() => delivered(daemon), { timeout: 60_000 }).toEqual([{ seq: 1, delivery: "sent" }, { seq: 2, delivery: "sent" }]);
  expect(live(daemon)?.iteration).toBe(2);
  expect(live(daemon)?.pause_reason).not.toBe(UNMEASURED);
  await expect(host).not.toContainText(UNMEASURED);
  const measured = await request<Array<{ agent: string; meta: { contextPct: number | null } | null }>>(daemon, "/api/sessions", undefined, "GET");
  expect(measured.find(s => s.agent === "codex")?.meta?.contextPct).toBe(35);
  await capture(page, "resumed-iteration-2");
});
