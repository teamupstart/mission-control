import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { COPILOT_PROFILE_ID, copilotRegion, daemonApi, evidence, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";

// Copilot ships with GPT-6.1 Terra on Codex at extra-high effort as its fallback.
// When Claude reports its usage limit, Copilot moves to
// it, in a read-only sandbox with no network, and the console's chip and the collapsed tab read
// "GPT-6.1 Terra (fallback)" with the reason. The fake Agent SDKs (Claude and Codex) answer every
// turn, so no model tokens are spent.

const capture = evidence("copilot-fallback");

interface RunRow { id: string; execution_slot: string; launch_state: string; fallback_reason: string | null; model: string; effort: string }

const liveRuns = (daemon: Parameters<typeof withDaemonDb>[0]) => withDaemonDb(daemon, (db) => db.prepare(
  `SELECT resident_runs.id, execution_slot, launch_state, fallback_reason, tasks.model, tasks.effort
     FROM resident_runs JOIN tasks ON tasks.id = resident_runs.task_id
    WHERE profile_id = ? AND ended_at IS NULL`,
).all(COPILOT_PROFILE_ID)) as RunRow[];

test("a usage limit moves Copilot to GPT-6.1 Terra and an operator request creates a backlog task on fallback", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await daemonApi(daemon, "/api/feature-flags", { kind: "flag", id: "resident-model-fallback", enabled: true }, "PUT");
  // A resident Codex launch reads its model's context window from the native catalog.
  mkdirSync(join(daemon.home, ".codex"), { recursive: true });
  writeFileSync(join(daemon.home, ".codex/models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-6.1-terra", context_window: 272_000, effective_context_window_percent: 95 },
  ] }));
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);
  await page.reload();
  await page.getByRole("button", { name: "Open Copilot", exact: true }).click();
  const console = copilotRegion(page);
  await expect(console.getByText("Sonnet 5.5", { exact: true })).toBeVisible();

  // Claude reports its usage limit: the run ends, and a new one starts on the fallback, launched
  // only because Codex opened its thread read-only with no network.
  const box = console.getByRole("textbox", { name: "Message Copilot" });
  await box.fill("E2E_CLAUDE_USAGE_LIMIT");
  await box.press("Enter");
  let moved: RunRow | undefined;
  await expect.poll(() => {
    moved = liveRuns(daemon).find((run) => run.id !== live.runId);
    return moved ? [moved.execution_slot, moved.launch_state] : null;
  }, { timeout: 60_000 }).toEqual(["fallback", "launched"]);
  expect(moved!.fallback_reason).toContain("Connectors are disabled");
  expect(moved).toMatchObject({ model: "gpt-6.1-terra", effort: "xhigh" });
  // The move is not a failure: the old run ends, and the supervisor counts no failed launch. The
  // replacement launches first and the old run ends when the move commits, so wait for it.
  await expect.poll(() => liveRuns(daemon).map((run) => run.id), { timeout: 30_000 }).toEqual([moved!.id]);
  const status = await daemonApi<{ failures: number; stoppedReason: string | null }>(daemon, "/api/copilot/status");
  expect([status.failures, status.stoppedReason]).toEqual([0, null]);

  // Open, the model chip names the fallback, and its description says why.
  const chip = console.getByText("GPT-6.1 Terra (fallback)", { exact: true });
  await expect(chip).toBeVisible({ timeout: 30_000 });
  await expect(chip).toHaveAccessibleDescription(/^Copilot is on its fallback model because of: .+\. It returns to its usual model/);
  await capture(console, "01-console-fallback-chip");

  // A real console message must be attributed to the person on the replacement
  // run. The Codex fixture calls the built MCP server with its launch arguments.
  const title = "Document the setup steps";
  await box.fill("E2E_COPILOT_CALL " + JSON.stringify({
    name: "create_task", arguments: { title, intent: "Update the README.", repository: daemon.repo, workflowId: null },
  }));
  await box.press("Enter");
  await expect(console.getByText(`Filed ${title} in the backlog.`)).toBeVisible({ timeout: 30_000 });
  const tasks = await daemonApi<Array<{ title: string; status: string }>>(daemon, "/api/tasks");
  expect(tasks.filter(task => task.title === title).map(task => task.status)).toEqual(["backlog"]);
  await expect(page.getByRole("button", { name: /^Backlog, 1 task waiting - next up: Document the setup steps/ })).toBeVisible();
  await capture(page, "03-fallback-created-task");

  // Collapsed, the tab says what Copilot is running on.
  await console.getByRole("button", { name: "Close Copilot" }).click();
  const tab = page.getByRole("button", { name: "Open Copilot", exact: true });
  await expect(tab).toContainText("GPT-6.1 Terra (fallback)");
  await capture(tab, "02-tab-fallback");
});
