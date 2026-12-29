import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { api, detail, start, yaml } from "../fixtures/coderabbit-workflow.ts";
import { expect, test } from "../fixtures/test.ts";
import { sessionCard } from "../../src/modv2/hooks/inbox-card.ts";
import { HomeDispatchInboxSchema } from "../../src/shared/home-dispatch.ts";
import { HomeDispatchWorkflowBandViewSchema } from "../../src/shared/home-dispatch-workflow-band.ts";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";

// Optional standalone comparison against an already built checkout of the pre-fix revision.
const baseline = process.env.MC_E2E_CODERABBIT_BASELINE;
const baselineEnv: Record<string, string> = baseline ? {
  MISSION_WEB_DIR: join(baseline, "dist/web"),
  MC_E2E_FEATURE_FLAGS_BUNDLE: join(baseline, "dist/server/index.mjs"),
} : {};
test.use({ legacyInbox: false, screenshot: "off", trace: "off", daemonEnv: baselineEnv });

for (const scenario of [
  { id: "clean", outcome: "passed", script: { mode: "clean" }, invocations: 1, exitCode: 0 },
  { id: "advisory-only", outcome: "passed", script: { reviewedFiles: true, unverified: 1, unverifiedExit: 2 }, invocations: 1, exitCode: 2 },
  { id: "missing-cli", outcome: "error", script: {}, cause: /CLI was not found/, invocations: 0 },
  { id: "signed-out", outcome: "error", script: { unauthenticated: true }, cause: /stored authentication could not be confirmed/, invocations: 0 },
  { id: "empty-exit-1", outcome: "error", script: { reviewFailure: "empty" }, cause: /without a completion event \(exit code 1\)/, invocations: 1 },
  { id: "rate-limit", outcome: "error", script: { mode: "incomplete", retryAfterSeconds: 0 }, cause: /rate limit/i, invocations: 1 },
  { id: "skipped", outcome: "skipped", script: {}, invocations: 0 },
  { id: "budget-spent", outcome: "budget_spent", script: {}, invocations: 1 },
] as const) {
  test.describe(scenario.id, () => {
    if (scenario.id === "missing-cli") test.use({
      daemonEnv: { ...baselineEnv, MISSION_CODERABBIT_BIN: "/nonexistent/mission-e2e-coderabbit" },
    });
    test("CodeRabbit operational status", async ({ dashboard, daemon }) => {
      test.setTimeout(120_000);
      const error = scenario.outcome === "error";
      const budget = scenario.outcome === "budget_spent";
      yaml(daemon, scenario.outcome === "skipped" ? null : "reviews: {}");
      for (const flag of ["headless-mode", "workflow-inbox-cards", "workflow-inbox-stage-ledger"]) {
        await api(daemon, "/api/feature-flags", { kind: "flag", id: flag, enabled: true }, "PUT");
      }
      const { id } = await start(dashboard, daemon, { script: scenario.script, ...(budget ? { group: true, maxRuns: 1 } : {}) });
      const attemptStatus = (attempt: WorkflowRunDetail["attempts"][number]) =>
        attempt.state === "error" ? "error" : (attempt.output as { status?: string } | null)?.status;
      const expectedRun = error ? "blocked" : "completed";
      await expect.poll(async () => {
        const result = await detail(daemon, id);
        return { state: result.run.status, outcomes: result.attempts.map(attemptStatus).sort() };
      }, { timeout: 60_000 }).toEqual({
        state: expectedRun, outcomes: budget ? ["budget_spent", "passed"] : [scenario.outcome],
      });
      const recorded = await detail(daemon, id);
      const attempt = recorded.attempts.find((row) => attemptStatus(row) === scenario.outcome)!;
      const output = attempt.output as { codeRabbitExecutionError?: true; changesRequested?: true; exitCode?: number };
      if ("cause" in scenario) expect(scenario.cause.test(attempt.error ?? "")).toBe(true);
      if ("exitCode" in scenario) expect(output.exitCode).toBe(scenario.exitCode);
      expect(output.codeRabbitExecutionError).toBe(error && !baseline ? true : undefined);
      expect(output.changesRequested).toBeUndefined();
      const verdict = (attempt.verdict as { verdict?: string } | null)?.verdict ?? null;
      expect(verdict).toBe(error ? null : "pass");
      expect(recorded.deliveries).toHaveLength(0);
      const trace = join(daemon.recordDir, "coderabbit.jsonl");
      const invocations = existsSync(trace)
        ? readFileSync(trace, "utf8").trim().split("\n").filter((row) => JSON.parse(row).args[0] === "review").length : 0;
      expect(invocations).toBe(scenario.invocations);

      const stageStatus = error ? "Failed" : budget ? "Passed, 1 not run" : scenario.outcome === "passed" ? "Passed" : "Skipped";
      const memberStatus = error ? "Command failed to run" : scenario.id === "advisory-only" ? "Passed with warning"
        : scenario.outcome === "passed" ? "Passed" : "Skipped";
      const pipelineMemberStatus = baseline && scenario.id === "advisory-only" ? "Passed" : memberStatus;
      await dashboard.goto(`${daemon.baseURL}/#/runs/${id}`);
      const stage = dashboard.locator(".wf-pipeline-stage").filter({ hasText: "coderabbit" });
      const stageChip = stage.locator(".wf-pipeline-stage-head .wf-pipeline-status");
      await expect(stageChip).toHaveText(stageStatus);
      const pipelineMembers = stage.locator(".wf-pipeline-reviewer .wf-pipeline-status");
      await expect(pipelineMembers).toContainText([pipelineMemberStatus]);
      const observedPipelineMembers = await pipelineMembers.allTextContents();
      const worklist = dashboard.locator(".wf-run-worklist-row").filter({ hasText: /Command · coderabbit/i });
      const row = worklist.filter({ has: dashboard.getByText(memberStatus, { exact: true }) });
      await expect(row.locator(".workflow-chip")).toHaveText(memberStatus);
      await row.click();
      const header = dashboard.getByRole("article").filter({ hasText: /Command · coderabbit/i }).locator(".wf-run-card-head");
      const cardWord = error && baseline ? "errored · attempt 1" : memberStatus;
      await expect(header.getByText(cardWord, { exact: true })).toBeVisible();

      const ledger = await dashboard.evaluate(async (runId) => {
        const response = await fetch(`/api/workflow-runs/${runId}?inbox=stage-ledger`);
        return ((await response.json()) as WorkflowRunDetail).stageLedger?.stages.map((stage) => ({
          stage: stage.status, members: stage.members.map((member) => member.status),
        })) ?? null;
      }, id);
      expect(ledger).toEqual(error ? [{ stage: baseline ? "Blocked" : "Failed", members: [baseline ? "Action required" : memberStatus] }] : null);

      const headers = { "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim(), "x-harness-surface": "cli" };
      const repo = encodeURIComponent(daemon.repo);
      const bandResponse = await fetch(`${daemon.baseURL}/dispatch/workflow-runs/${id}?repo=${repo}`, { headers });
      expect(bandResponse.ok).toBe(true);
      const band = HomeDispatchWorkflowBandViewSchema.parse(await bandResponse.json()).stages?.[0];
      const bandWord = band?.rows.find((row) => row.key === attempt.nodeId)?.meta.split(" · ")[0];
      // The headless route is session-scoped. The operator-only advisory warning is redacted.
      expect(bandWord?.toLowerCase()).toBe((scenario.id === "advisory-only" ? "Passed" : memberStatus).toLowerCase());
      expect(band?.statusLabel).toBe(error && !baseline ? "Failed" : undefined);

      const inboxResponse = await fetch(`${daemon.baseURL}/dispatch/inbox?repo=${repo}`, { headers });
      expect(inboxResponse.ok).toBe(true);
      const inboxItem = HomeDispatchInboxSchema.parse(await inboxResponse.json()).items.find(
        (item) => item.run?.checks.some((check) => check.name === attempt.nodeId));
      const compact = inboxItem ? sessionCard(inboxItem, 44).lines.flatMap((line) => line.map((span) => span.text)) : [];
      if (error) {
        expect(inboxItem).toBeDefined();
        expect(compact.some((line) => line.includes(memberStatus))).toBe(!baseline);
      }

      await dashboard.goto(`${daemon.baseURL}/#/fleet`);
      await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
      await dashboard.getByRole("tablist", { name: "Session detail" }).getByRole("tab", { name: /Workflows$/ }).click();
      const rung = dashboard.locator(".wf-ladder-rung").filter({ hasText: /Command · coderabbit/i });
      await expect(rung.locator(".wf-ladder-state")).toHaveText(stageStatus);
      const ladderMembers = rung.locator(".wf-ladder-member-state");
      await expect(ladderMembers).toContainText([memberStatus]);
      const observedLadderMembers = await ladderMembers.allTextContents();

      await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
      await dashboard.reload();
      const peek = dashboard.locator(".wf-tile-peek").filter({ hasText: "Arbitrary CodeRabbit workflow" });
      const meter = peek.getByRole("img", { name: new RegExp(`: ${stageStatus}$`) });
      await expect(meter).toBeVisible();
      const caption = peek.locator(".wf-stage-caption > span");
      await expect(caption).toHaveText(stageStatus);

      if (process.env.MC_E2E_EVIDENCE) console.log(JSON.stringify({
        build: baseline ? "baseline" : "repaired", caseId: scenario.id, runId: id, attemptId: attempt.id,
        outcome: scenario.outcome, attemptState: attempt.state, verdict, reviewInvocations: invocations, exitCode: output.exitCode ?? null,
        repairPackets: recorded.deliveries.length,
        pipeline: stageStatus, pipelineMembers: observedPipelineMembers, worklist: memberStatus, checkCard: cardWord,
        ladder: stageStatus, ladderMembers: observedLadderMembers, boardMeter: await meter.getAttribute("aria-label"),
        boardPeek: await caption.textContent(), ledger,
        band: band?.tone, bandStage: band?.statusLabel ?? null, bandMember: bandWord ?? null,
        compact: inboxItem?.run?.checks.find((row) => row.name === attempt.nodeId)?.state ?? null,
        compactErrorLabel: compact.some((line) => line.includes("Command failed to run")) ? "Command failed to run" : null,
      }));
    });
  });
}
