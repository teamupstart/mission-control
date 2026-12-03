import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { PipelineCommission } from "../../src/shared/pipeline.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";

test("Sitrep copies the finished task title in a Markdown Pipeline reason", async ({ daemon, dashboard }) => {
  const finishedId = "22222222-2222-4222-8222-222222222222";
  const title = "Retire the old table";
  const commission: PipelineCommission = {
    id: "report-commission", taskId: "pipeline-task", provider: "ai-conductor",
    repoRoot: daemon.repo, correlationId: "report-commission", lifecycle: "failed",
    attempts: [], activeAttempt: 1, steps: [], currentStep: null,
    tier: null, track: null, project: null, authoringWorktree: null, authoringBranch: null,
    planSlug: null, handoff: null, linkedRun: null, blocker: null,
    error: `Waiting for ${finishedId}`, createdAt: 1, updatedAt: 1,
  };

  // Seed the isolated database while the daemon is down so boot hydrates the saved commission.
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    db.prepare(`INSERT INTO tasks (id, title, intent, kind, agent, repo_root, status, created_at, updated_at)
      VALUES (?, ?, '', 'ship', 'claude', ?, 'done', 1, 1)`).run(finishedId, title, commission.repoRoot);
    db.prepare(`INSERT INTO pipeline_commissions
      (id, task_id, provider, repo_root, correlation_id, state_json, active_attempt, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      commission.id, commission.taskId, commission.provider, commission.repoRoot,
      commission.correlationId, JSON.stringify(commission), commission.activeAttempt,
      commission.createdAt, commission.updatedAt,
    );
  });
  await daemon.restart();

  const reason = `Pipeline needs attention: Waiting for "${title}"`;
  await dashboard.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await dashboard.reload();
  await expect(dashboard.getByRole("button", { name: "Dispatch" })).toBeVisible();
  await dashboard.keyboard.press("Shift+P");
  const sitrep = dashboard.getByRole("dialog", { name: "Sitrep" });
  await sitrep.getByRole("button", { name: "Copy as markdown" }).click();
  await expect(sitrep.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
  const copied = await dashboard.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain(reason);
  expect(copied).not.toContain(finishedId);

  const response = await dashboard.goto(`${daemon.baseURL}/api/report.md`);
  expect(response?.status()).toBe(200);
  const report = dashboard.locator("pre");
  await expect(report).toBeVisible();
  await expect(report).toContainText(reason);
  await expect(report).not.toContainText(finishedId);

  if (process.env.MC_E2E_EVIDENCE) {
    const output = artifactsDir("report-markdown");
    mkdirSync(output, { recursive: true });
    await dashboard.screenshot({ path: join(output, "resolved-pipeline-reason.png") });
  }
});
