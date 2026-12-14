import { mkdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import type { WorkflowConfig, WorkflowJudgeRepairPolicy, WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

// The real settings write controls real workflow rounds; all model calls hit the fixture CLI.
const EVIDENCE = artifactsDir("workflow-judge-passes");
async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return await response.json() as T;
}
async function shoot(page: Page, name: string, keepHover = false): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  if (!keepHover) await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png` });
}

test("judge-pass checkbox defaults on, persists changes, and leads the reordered repository section", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1440, height: 1200 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
  const checkbox = dashboard.getByRole("checkbox", { name: "Skip judges that already passed" });
  await expect(checkbox).toBeEnabled();
  await expect(checkbox).toBeChecked();
  const judges = dashboard.locator('[data-anchor="workflows/judge-passes"]');
  const commands = dashboard.locator('[data-anchor="workflows/checks"]');
  const repositories = dashboard.locator('[data-anchor="workflows/allowlist"]');
  const boxes = await Promise.all([judges.boundingBox(), commands.boundingBox(), repositories.boundingBox()]);
  expect(boxes[0]!.y + boxes[0]!.height).toBeLessThan(boxes[1]!.y);
  expect(boxes[1]!.y + boxes[1]!.height).toBeLessThan(boxes[2]!.y);
  await expect(repositories.getByRole("button", { name: /Manage in Trust/ })).toBeVisible();
  await checkbox.hover();
  await expect(dashboard.locator(".tooltip")).toHaveText(
    "Keep earned judge passes across repair rounds. Turn off to review every judge again.",
  );
  await expect(dashboard.locator(".tooltip")).toBeVisible();
  await shoot(dashboard, "settings-tooltip", true);
  await shoot(dashboard, "settings-default");
  await checkbox.uncheck();
  await expect.poll(async () => (await api<WorkflowConfig>(daemon, "/api/workflows/config")).skipPassedJudges).toBe(false);
  await dashboard.reload();
  await expect(checkbox).toBeEnabled();
  await expect(checkbox).not.toBeChecked();
  await checkbox.check();
  await expect.poll(async () => (await api<WorkflowConfig>(daemon, "/api/workflows/config")).skipPassedJudges).toBe(true);
});

for (const { enabled, changedFeedback } of [
  { enabled: true, changedFeedback: false },
  { enabled: false, changedFeedback: false },
  { enabled: true, changedFeedback: true },
]) {
  const reuse = enabled && !changedFeedback;
  const behavior = changedFeedback ? "rerun a passed judge after changed feedback"
    : enabled ? "skip the passed judge" : "rerun judges when unchecked";
  test(`repair rounds ${behavior}`, async ({ dashboard, daemon }) => {
    if (reuse) await dashboard.request.put(`${daemon.baseURL}/api/telemetry/config`, { data: { enabled: true } });
    await dashboard.goto(`${daemon.baseURL}/#/settings/workflows`);
    const checkbox = dashboard.getByRole("checkbox", { name: "Skip judges that already passed" });
    await expect(checkbox).toBeEnabled();
    await checkbox.setChecked(enabled);
    await expect.poll(async () => (await api<WorkflowConfig>(daemon, "/api/workflows/config")).skipPassedJudges).toBe(enabled);
    await api(daemon, "/api/tasks", {
      repoRoot: daemon.repo, title: "Judge pass repair", intent: "Hold a session for review",
      agent: "claude", workflowId: null,
    });
    let sessionId = "";
    await expect.poll(async () => {
      const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
      sessionId = sessions[0]?.id ?? "";
      return sessions[0]?.state;
    }).toBe("idle");
    const first = await api<{ id: string }>(daemon, "/api/personas", {
      name: "First judge", guidanceMarkdown: "# First judge\n\nE2E_PASS_VERDICT",
    });
    const second = await api<{ id: string }>(daemon, "/api/personas", {
      name: "Second judge", guidanceMarkdown: "# Second judge\n\nE2E_FAIL_VERDICT",
    });
    const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
      name: "Cumulative judge review",
      draft: {
        nodes: [
          { id: "session", kind: "session", position: { x: 0, y: 0 } },
          { id: "first", kind: "persona", personaId: first.id, position: { x: 200, y: 0 } },
          { id: "second", kind: "persona", personaId: second.id, position: { x: 400, y: 0 } },
          { id: "end", kind: "end", outcome: "Approved", position: { x: 600, y: 0 } },
        ],
        edges: [
          { id: "s-first", source: "session", sourcePort: "submitted", target: "first", targetPort: "activate" },
          { id: "first-pass", source: "first", sourcePort: "pass", target: "second", targetPort: "activate" },
          { id: "first-fail", source: "first", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
          { id: "second-pass", source: "second", sourcePort: "pass", target: "end", targetPort: "terminal" },
          { id: "second-fail", source: "second", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        ],
      },
    });
    await dashboard.goto(`${daemon.baseURL}/#/library/workflows/${workflow.workflow.id}`);
    await expect(dashboard.locator(".wf-pipeline-repair")).toHaveText(
      "Any fail returns the submission to Session for repair, then a new round starts.",
    );
    const published = await api<{ version: { id: string } }>(daemon, `/api/workflows/${workflow.workflow.id}/publish`, { expectedDraftRevision: 1 });
    const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
      workflowVersionId: published.version.id, sessionId, deliveryMode: "preview",
    });
    const { run } = await api<WorkflowRunDetail>(daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "round-1" });
    const probe = () => api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${run.id}`);
    await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("waiting_for_session");
    const original = (await probe()).attempts.find((attempt) => attempt.nodeId === "first")!;
    if (changedFeedback) {
      await api(daemon, `/api/workflow-runs/${run.id}/set-persona-directive`, {
        requestId: "recheck-first", nodeId: "first", feedback: "E2E_DIRECTIVE_PASS_VERDICT",
      });
    }
    await api(daemon, `/api/workflow-runs/${run.id}/set-persona-directive`, {
      requestId: "fix-second", nodeId: "second", feedback: "E2E_DIRECTIVE_PASS_VERDICT",
    });
    await api(daemon, `/api/workflow-runs/${run.id}/resubmit`, { requestId: "round-2", resubmitUnchanged: true });
    await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("completed");
    const detail = await probe();
    const repair = detail.submissions.find((submission) => submission.round === 2)!;
    const judges = detail.attempts.filter((attempt) => attempt.submissionId === repair.id && attempt.persona);
    expect(judges.find((attempt) => attempt.nodeId === "first")?.runner).toBe(reuse ? null : "claude");
    expect(judges.find((attempt) => attempt.nodeId === "second")?.runner).toBe("claude");
    if (reuse) expect(judges.find((attempt) => attempt.nodeId === "first")?.output).toEqual({ outcome: "pass", reusedPassAttemptId: original.id });
    if (changedFeedback) expect(judges.find((attempt) => attempt.nodeId === "first")?.operatorDirective?.feedback).toBe("E2E_DIRECTIVE_PASS_VERDICT");
    await dashboard.setViewportSize({ width: 1800, height: 1100 });
    await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
    await expect(dashboard.getByText(
      "Findings can start a repair round. At its limit, a judge can be skipped or the run can pause.", { exact: true },
    )).toBeVisible();
    const pipeline = dashboard.locator(".wf-pipeline-strip");
    const row = pipeline.locator("li.wf-pipeline-reviewer").filter({ hasText: "First judge" });
    if (reuse) {
      await expect(row).toContainText("Not re-run");
      await expect(pipeline.getByRole("button", { name: /Passed in Round 1.*Show that round/ }).first()).toBeVisible();
      await shoot(dashboard, "repair-skips-passed-judge");
      await pipeline.getByRole("button", { name: /Passed in Round 1.*Show that round/ }).first().click();
      await expect(row).toContainText("Passed");
      // Filtering exists only when the ledger contains a packet from a different round.
      // This real repair has a round-one packet and a completed second round.
      await dashboard.getByRole("group", { name: "Select a round" }).getByRole("button", { name: /^Round 2/ }).click();
      const selections = () => withDaemonDb(daemon, (db) => db.prepare("SELECT COUNT(*) AS n FROM telemetry_journal WHERE name = 'mission.feature.entry' AND json_extract(facts_json, '$.feature') = 'runs' AND json_extract(facts_json, '$.action') = 'select'").get()!.n as number);
      const selected = selections();
      // The automatic first selection is already visible. Clicking it pins local state,
      // but only moving to the next item represents another feature-use outcome.
      await dashboard.clock.install();
      await dashboard.locator("button.wf-run-worklist-row[aria-current='true']").click();
      await dashboard.getByRole("button", { name: "Next item", exact: true }).click();
      await dashboard.clock.runFor(200);
      await expect.poll(selections).toBe(selected + 1);
      await dashboard.locator("button.wf-run-worklist-row[aria-current='true']").click();
      await dashboard.clock.runFor(200);
      expect(selections()).toBe(selected + 1);
      await dashboard.getByRole("tab", { name: /^Deliveries/ }).click();
      await dashboard.clock.runFor(200);
      await dashboard.getByRole("button", { name: "Show round 2 only" }).click();
      await expect(dashboard.getByText(/Showing round 2's 0 of/)).toBeVisible();
      await dashboard.getByRole("button", { name: "Show every round" }).click();
      await dashboard.clock.runFor(200);
      await expect(dashboard.getByText(/Showing all .* packets, every round/)).toBeVisible();
      const filters = () => withDaemonDb(daemon, (db) => db.prepare("SELECT COUNT(*) AS n FROM telemetry_journal WHERE name = 'mission.feature.entry' AND json_extract(facts_json, '$.feature') = 'runs' AND json_extract(facts_json, '$.action') = 'filter'").get()!.n as number);
      await expect.poll(filters).toBe(2);
    } else {
      await expect(row).toContainText("Passed");
      await expect(row).not.toContainText("Not re-run");
    }
  });
}

async function startJudgeRepairReview(daemon: DaemonHandle, {
  judgeRepairPolicy, maxRepairRounds = 5, remainingJudgeFails = false,
}: {
  judgeRepairPolicy?: WorkflowJudgeRepairPolicy;
  maxRepairRounds?: number;
  remainingJudgeFails?: boolean;
}) {
  await api(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Judge repair limit", intent: "Review this work",
    agent: "claude", workflowId: null,
  });
  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    sessionId = sessions[0]?.id ?? "";
    return sessions[0]?.state;
  }).toBe("idle");
  const first = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Repeat judge", guidanceMarkdown: "# Repeat judge\n\nE2E_FAIL_VERDICT",
  });
  const second = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Remaining judge",
    guidanceMarkdown: remainingJudgeFails ? "# Remaining judge\n\nE2E_FAIL_VERDICT" : "# Remaining judge\n\nE2E_PASS_VERDICT",
  });
  const { workflow } = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Per-judge repair budget",
    bindingDefaults: {
      triggerMode: "manual", deliveryMode: "preview", maxRepairRounds,
      judgeRepairPolicy,
    },
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "first", kind: "persona", personaId: first.id, position: { x: 200, y: 0 } },
        { id: "second", kind: "persona", personaId: second.id, position: { x: 400, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 600, y: 0 } },
      ],
      edges: [
        { id: "s-first", source: "session", sourcePort: "submitted", target: "first", targetPort: "activate" },
        { id: "first-pass", source: "first", sourcePort: "pass", target: "second", targetPort: "activate" },
        { id: "first-fail", source: "first", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        { id: "second-pass", source: "second", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "second-fail", source: "second", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  const { version } = await api<{ version: { id: string } }>(daemon, `/api/workflows/${workflow.id}/publish`, {
    expectedDraftRevision: 1,
  });
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: version.id, sessionId,
  });
  const { run } = await api<WorkflowRunDetail>(daemon, `/api/workflow-bindings/${binding.id}/submit`, {
    requestId: "initial",
  });
  const base = `/api/workflow-runs/${run.id}`;
  const probe = () => api<WorkflowRunDetail>(daemon, base);
  await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("waiting_for_session");
  return { run, base, probe };
}

for (const { exhaustion, disablePreview, behavior } of [
  { exhaustion: "skip", disablePreview: false, behavior: "automatic skip persists across repairs with the preview enabled" },
  { exhaustion: "skip", disablePreview: true, behavior: "automatic skip preserves the next judge's repair allowance and survives preview disablement" },
  { exhaustion: "pause", disablePreview: true, behavior: "an operator-selected skip persists into the next repair after disabling the preview" },
] as const) {
  test(behavior, async ({ dashboard, daemon }) => {
    const { run, base, probe } = await startJudgeRepairReview(daemon, {
      judgeRepairPolicy: { maxRounds: 1, exhaustion },
      remainingJudgeFails: true,
    });
    if (exhaustion === "skip") {
      // A distinct final finding can only come from the verdict recorded at exhaustion.
      await api(daemon, `${base}/set-persona-directive`, {
        requestId: "reword-final-finding", nodeId: "first", feedback: "E2E_DIRECTIVE_REWORD_VERDICT",
      });
    }
    await api(daemon, `${base}/resubmit`, { requestId: "first-repair", resubmitUnchanged: true });
    if (exhaustion === "pause") {
      await expect.poll(async () => (await probe()).run.currentPhase, { timeout: 40_000 }).toBe("judge_repair_limit");
      const paused = await probe();
      expect(paused.attempts.filter(({ nodeId }) => nodeId === "first")).toHaveLength(2);
      expect(paused.attempts.some(({ nodeId }) => nodeId === "second")).toBe(false);
      await dashboard.setViewportSize({ width: 1440, height: 1000 });
      await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
      await expect(dashboard.getByText("Repeat judge reached its limit of 1 repair round.")).toBeVisible();
      await shoot(dashboard, "judge-repair-paused-run");

      const flag = await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
        data: { kind: "flag", id: "workflow-judge-repair-limits", enabled: false },
      });
      expect(flag.ok()).toBe(true);
      await dashboard.reload();
      await expect(dashboard.getByText("Repeat judge reached its limit of 1 repair round.")).toBeVisible();
      const held = await probe();
      expect(held.run).toMatchObject({ status: "blocked", currentPhase: "judge_repair_limit" });
      expect(held.attempts.some(({ nodeId }) => nodeId === "second")).toBe(false);
      const skip = dashboard.getByRole("button", { name: "Skip judge and continue" });
      await expect(skip).toBeEnabled();
      await shoot(dashboard, "judge-repair-preview-off-pause");
      await skip.click();
    }
    await expect.poll(async () => {
      const detail = await probe();
      return detail.run.currentPhase === "persona_feedback" && detail.summary.round === 2;
    }, { timeout: 40_000 }).toBe(true);
    const firstRepairDetail = await probe();
    const firstRepair = firstRepairDetail.submissions.find(({ round }) => round === 2)!;
    expect(firstRepairDetail.attempts.find(({ submissionId, nodeId }) =>
      submissionId === firstRepair.id && nodeId === "first")).toMatchObject({
      state: "completed", runner: "claude", output: { judgeRepairSkip: 1 },
    });
    const downstreamFailures = firstRepairDetail.attempts.filter(({ nodeId }) => nodeId === "second");
    expect(downstreamFailures).toHaveLength(1);
    const downstream = downstreamFailures[0]!;
    expect(downstream).toMatchObject({
      submissionId: firstRepair.id, state: "completed", runner: "claude", verdict: { verdict: "fail" },
    });
    expect(downstream.output).not.toHaveProperty("judgeRepairSkip");
    expect(downstream.output).not.toHaveProperty("judgeRepairPause");
    expect(firstRepairDetail.receipts.filter(({ sourceAttemptId }) => sourceAttemptId === downstream.id)
      .map(({ edgeId }) => edgeId)).toEqual(["second-fail"]);

    if (exhaustion === "skip" && disablePreview) {
      // Check the finding before resubmitting, while the exhaustion round is the latest.
      await dashboard.setViewportSize({ width: 1440, height: 1000 });
      await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
      const round = dashboard.getByRole("group", { name: "Select a round" })
        .getByRole("button", { name: /^Round 2\b/ });
      await round.click();
      await expect(round).toHaveAttribute("aria-pressed", "true");
      const worklist = dashboard.getByRole("region", { name: "Review worklist" });
      const segments = worklist.getByRole("group", { name: "Worklist segment" });
      const blocking = segments.getByRole("button", { name: "Blocking 1", exact: true });
      await blocking.click();
      await expect(blocking).toHaveAttribute("aria-pressed", "true");
      await expect(worklist.getByRole("button", { name: /E2E reworded change\b/ })).toHaveCount(0);
      await segments.getByRole("button", { name: /^Archive \d+$/ }).click();
      const finalFinding = worklist.getByRole("button", { name: /^Unconfirmed E2E reworded change\b/ });
      await expect(finalFinding).toBeVisible();
      await expect(finalFinding).toContainText("Last raised in round 2");
      await shoot(dashboard, "judge-repair-exhaustion-round-archive");

      const flag = await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
        data: { kind: "flag", id: "workflow-judge-repair-limits", enabled: false },
      });
      expect(flag.ok()).toBe(true);
    }
    const { config } = await api<{ config: { overrides: Record<string, boolean> } }>(daemon, "/api/feature-flags");
    expect(config.overrides["workflow-judge-repair-limits"]).toBe(disablePreview ? false : undefined);
    await api(daemon, `${base}/set-persona-directive`, {
      requestId: "fix-remaining-judge", nodeId: "second", feedback: "E2E_DIRECTIVE_PASS_VERDICT",
    });
    await api(daemon, `${base}/resubmit`, { requestId: "second-repair", resubmitUnchanged: true });
    await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("completed");
    const final = await probe();
    const repeat = final.attempts.filter(({ nodeId }) => nodeId === "first");
    expect(repeat.filter(({ runner }) => runner)).toHaveLength(2);
    expect(final.summary.round).toBe(3);
    const secondRepair = final.submissions.find(({ round }) => round === 3)!;
    const repairedAttempts = final.attempts.filter(({ submissionId }) => submissionId === secondRepair.id);
    const skipped = repairedAttempts.find(({ nodeId }) => nodeId === "first")!;
    expect(skipped).toMatchObject({ state: "completed", runner: null, output: { judgeRepairSkip: 1 } });
    expect(final.llmCalls?.filter(({ nodeAttemptId }) => nodeAttemptId === skipped.id)).toEqual([]);
    expect(repairedAttempts.find(({ nodeId }) => nodeId === "second")).toMatchObject({
      state: "completed", runner: "claude",
      verdict: { verdict: "pass", summary: "Deterministic e2e directive approval" },
    });
    if (exhaustion === "pause") {
      await dashboard.reload();
      await expect(dashboard.getByRole("group", { name: "Select a round" })
        .getByRole("button", { name: /^Round 3\b/ })).toHaveAttribute("aria-pressed", "true");
      const judge = dashboard.locator("li.wf-pipeline-reviewer").filter({ hasText: "Repeat judge" });
      await expect(judge.getByText("Skipped", { exact: true })).toBeVisible();
      await shoot(dashboard, "judge-repair-operator-skip-later-round");
    }
    if (exhaustion === "skip" && disablePreview) {
      await dashboard.setViewportSize({ width: 1440, height: 1000 });
      await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
      await dashboard.getByRole("group", { name: "Select a round" })
        .getByRole("button", { name: /^Round 3\b/ }).click();
      await expect(dashboard.getByText("Skipped", { exact: true }).first()).toBeVisible();
      await expect(dashboard.getByRole("button", { name: "Passed 1" })).toBeVisible();
      await shoot(dashboard, "judge-repair-skipped-run");

      await dashboard.getByRole("group", { name: "Worklist segment" })
        .getByRole("button", { name: /^Archive \d+$/ }).click();
      const worklist = dashboard.getByRole("region", { name: "Review worklist" });
      await worklist.getByRole("button", { name: /^Skipped Repeat judge\b/ }).click();
      const skippedVerdict = worklist.getByRole("article").filter({ hasText: "Repeat judge" });
      await expect(skippedVerdict.getByText("Skipped", { exact: true })).toBeVisible();
      await expect(skippedVerdict.getByText(
        "Repeat judge reached its limit of 1 repair round and was skipped for the rest of this run.", { exact: true },
      )).toBeVisible();
      await expect(skippedVerdict.getByRole("heading", { name: "Approval rationale" })).toHaveCount(0);
      await skippedVerdict.scrollIntoViewIfNeeded();
      await shoot(dashboard, "judge-repair-archived-verdict");
      const earlierFinding = dashboard.getByRole("button", { name: /^Unconfirmed E2E requested change\b/ });
      const finalFinding = dashboard.getByRole("button", { name: /^Unconfirmed E2E reworded change\b/ });
      await expect(earlierFinding).toContainText("Last raised in round 1");
      await expect(finalFinding).toContainText("Last raised in round 2");
      await finalFinding.click();
      await expect(dashboard.getByText("This reviewer is scripted to restate its objection", { exact: true })).toBeVisible();
      await shoot(dashboard, "judge-repair-skipped-archive");
    }
  });
}

test("the shipped policy skips a judge on the seventh unsuccessful repair without enabling a flag", async ({ daemon }) => {
  const { base, probe } = await startJudgeRepairReview(daemon, { maxRepairRounds: 15 });
  expect((await probe()).binding.judgeRepairPolicy).toEqual({ maxRounds: 7, exhaustion: "skip" });

  for (let repair = 1; repair <= 7; repair++) {
    await api(daemon, `${base}/resubmit`, { requestId: `shipped-limit-repair-${repair}`, resubmitUnchanged: true });
    const status = repair === 7 ? "completed" : "waiting_for_session";
    await expect.poll(async () => {
      const detail = await probe();
      return { round: detail.summary.round, status: detail.run.status };
    }, { timeout: 40_000 }).toEqual({ round: repair + 1, status });
  }

  const completed = await probe();
  const submission = completed.submissions.find(({ round }) => round === 8)!;
  const finalAttempts = completed.attempts.filter(({ submissionId }) => submissionId === submission.id);
  expect(finalAttempts.find(({ nodeId }) => nodeId === "first")).toMatchObject({
    output: { judgeRepairSkip: 7 }, state: "completed",
  });
  expect(finalAttempts.find(({ nodeId }) => nodeId === "second")).toMatchObject({
    verdict: { verdict: "pass" }, state: "completed",
  });
});

test("the judge budget counts distinct rounds and skips only after the final allowed repair fails", async ({
  daemon,
}) => {
  const { base, probe } = await startJudgeRepairReview(daemon, {
    judgeRepairPolicy: { maxRounds: 2, exhaustion: "skip" },
  });
  const initial = await probe();
  const firstSubmission = initial.submissions.find(({ round }) => round === 1)!;
  const firstAttempt = initial.attempts.find(({ nodeId }) => nodeId === "first")!;
  const seedEvidenceSegment = (db: DatabaseSync, parentId: string, status: "waiting_for_session" | "running") => {
    const id = `${parentId}-recovered-evidence`;
    const segment = db.prepare(`
      INSERT INTO workflow_submissions (
        id, run_id, round, segment, parent_submission_id, refinement_reason, mode, trigger_source,
        trigger_key, evidence_group_key, evidence_fingerprint, context_json, evidence_json,
        status, created_at, updated_at, completed_at
      )
      SELECT ?, run_id, round, segment + 1, id, 'evidence_recovery', mode, trigger_source,
        ?, evidence_group_key, evidence_fingerprint, context_json, evidence_json,
        ?, created_at + 1, updated_at + 1, NULL
      FROM workflow_submissions WHERE id = ?
    `).run(id, `evidence-recovery:${id}`, status, parentId);
    expect(segment.changes).toBe(1);
    return id;
  };
  // Reuse the real verdict for a repeated attempt and a separate evidence segment in round 1.
  const segmentId = withDaemonDb(daemon, db => {
    const id = seedEvidenceSegment(db, firstSubmission.id, "waiting_for_session");
    const copyFailure = db.prepare(`
      INSERT INTO workflow_node_attempts (
        id, submission_id, node_id, attempt, state, persona_snapshot_json, runner_id, model_id,
        verdict_json, output_json, input_fingerprint, created_at, updated_at, started_at, finished_at
      )
      SELECT ?, ?, node_id, attempt + ?, state, persona_snapshot_json, runner_id, model_id,
        verdict_json, output_json, input_fingerprint, created_at, updated_at, started_at, finished_at
      FROM workflow_node_attempts WHERE id = ?
    `);
    expect(copyFailure.run("repeated-failure-in-round-one", firstSubmission.id, 1, firstAttempt.id).changes).toBe(1);
    expect(copyFailure.run("failure-in-recovered-evidence", id, 0, firstAttempt.id).changes).toBe(1);
    return id;
  });
  const seeded = await probe();
  expect(seeded.submissions.filter(({ round }) => round === 1)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: firstSubmission.id, segment: 0 }),
    expect.objectContaining({ id: segmentId, segment: 1, parentSubmissionId: firstSubmission.id }),
  ]));
  const failures = seeded.attempts.filter(({ nodeId }) => nodeId === "first");
  expect(failures.map(({ submissionId }) => submissionId).sort())
    .toEqual([firstSubmission.id, firstSubmission.id, segmentId].sort());
  for (const attempt of failures) {
    expect(attempt).toMatchObject({ state: "completed", verdict: { verdict: "fail" } });
    expect(attempt.runner).not.toBeNull();
  }

  await api(daemon, `${base}/resubmit`, { requestId: "first-counted-repair", resubmitUnchanged: true });
  await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("waiting_for_session");
  const beforeRecovery = await probe();
  const firstRepair = beforeRecovery.submissions.find(({ round, segment }) => round === 2 && segment === 0)!;
  expect(beforeRecovery.attempts.find(({ submissionId, nodeId }) =>
    submissionId === firstRepair.id && nodeId === "first")).toMatchObject({
    state: "completed", runner: "claude", verdict: { verdict: "fail" },
  });

  // Keep the completed round 2 failure while resuming evaluation in a new segment of that round.
  await daemon.shutdown();
  const repairSegmentId = withDaemonDb(daemon, db => {
    const id = seedEvidenceSegment(db, firstRepair.id, "running");
    const run = db.prepare(`UPDATE workflow_runs
      SET status = 'running', current_phase = 'persona_review', gate_state_json = NULL
      WHERE id = ? AND status = 'waiting_for_session'`).run(beforeRecovery.run.id);
    expect(run.changes).toBe(1);
    return id;
  });
  await daemon.restart();
  await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 })
    .toMatch(/^(waiting_for_session|completed|blocked)$/);
  const belowLimit = await probe();
  expect(belowLimit.run).toMatchObject({ status: "waiting_for_session", currentPhase: "persona_feedback" });
  expect(belowLimit.submissions.find(({ id }) => id === repairSegmentId)).toMatchObject({
    round: 2, segment: 1, parentSubmissionId: firstRepair.id,
  });
  const firstRepairAttempt = belowLimit.attempts.find(({ submissionId, nodeId }) =>
    submissionId === repairSegmentId && nodeId === "first")!;
  expect(firstRepairAttempt).toMatchObject({
    state: "completed", runner: "claude", verdict: { verdict: "fail" },
  });
  expect(belowLimit.receipts.filter(({ sourceAttemptId }) => sourceAttemptId === firstRepairAttempt.id)
    .map(({ edgeId }) => edgeId)).toEqual(["first-fail"]);
  expect(belowLimit.attempts.some(({ nodeId }) => nodeId === "second")).toBe(false);

  await api(daemon, `${base}/resubmit`, { requestId: "last-counted-repair", resubmitUnchanged: true });
  await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("completed");
  const exhausted = await probe();
  const lastRepair = exhausted.submissions.find(({ round }) => round === 3)!;
  const lastAttempt = exhausted.attempts.find(({ submissionId, nodeId }) =>
    submissionId === lastRepair.id && nodeId === "first");
  expect(lastAttempt?.output).toMatchObject({ judgeRepairSkip: 2, originalVerdict: { verdict: "fail" } });
  expect(exhausted.attempts.find(({ submissionId, nodeId }) =>
    submissionId === lastRepair.id && nodeId === "second")?.runner).toBeTruthy();
});

test("a judge's earned pass on its final allowed repair lets the next judge run", async ({
  daemon,
}) => {
  const judgeRepairPolicy = { maxRounds: 1, exhaustion: "pause" } as const;
  const { base, probe } = await startJudgeRepairReview(daemon, { judgeRepairPolicy });
  const initial = await probe();
  expect(initial.binding.judgeRepairPolicy).toEqual(judgeRepairPolicy);
  expect(initial.attempts.find(({ nodeId }) => nodeId === "first")?.verdict).toMatchObject({ verdict: "fail" });
  await api(daemon, `${base}/set-persona-directive`, {
    requestId: "approve-final-repair", nodeId: "first", feedback: "E2E_DIRECTIVE_PASS_VERDICT",
  });
  await api(daemon, `${base}/resubmit`, { requestId: "final-allowed-repair", resubmitUnchanged: true });
  await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("completed");

  const completed = await probe();
  expect(completed.summary.round).toBe(2);
  const repair = completed.submissions.find(({ round }) => round === 2)!;
  const attempts = completed.attempts.filter(({ submissionId }) => submissionId === repair.id);
  const approved = attempts.find(({ nodeId }) => nodeId === "first")!;
  expect(approved).toMatchObject({
    state: "completed",
    runner: "claude",
    verdict: { verdict: "pass", summary: "Deterministic e2e directive approval" },
  });
  expect(approved.output).not.toHaveProperty("judgeRepairPause");
  expect(approved.output).not.toHaveProperty("judgeRepairSkip");
  expect(completed.receipts.filter(({ sourceAttemptId }) => sourceAttemptId === approved.id)
    .map(({ edgeId }) => edgeId)).toEqual(["first-pass"]);
  expect(attempts.find(({ nodeId }) => nodeId === "second")).toMatchObject({
    state: "completed", runner: "claude", verdict: { verdict: "pass" },
  });
});

test("the workflow-wide cap blocks another repair while the judge still has allowance", async ({
  dashboard, daemon,
}) => {
  const { base, probe } = await startJudgeRepairReview(daemon, {
    maxRepairRounds: 1,
    judgeRepairPolicy: { maxRounds: 3, exhaustion: "pause" },
  });
  await api(daemon, `${base}/resubmit`, { requestId: "last-workflow-repair", resubmitUnchanged: true });
  await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("waiting_for_session");
  const refused = await dashboard.request.post(daemon.baseURL + base + "/resubmit", {
    data: { requestId: "over-workflow-limit", resubmitUnchanged: true },
  });
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "workflow_round_limit" });
  const exhausted = await probe();
  expect(exhausted.run).toMatchObject({ status: "blocked", currentPhase: "round_limit", maxRepairRounds: 1 });
  expect(exhausted.submissions.map(({ round }) => round).sort()).toEqual([1, 2]);
  expect(exhausted.attempts.filter(({ nodeId }) => nodeId === "first").map(({ verdict }) => verdict))
    .toEqual([expect.objectContaining({ verdict: "fail" }), expect.objectContaining({ verdict: "fail" })]);
  expect(exhausted.attempts.some(({ nodeId }) => nodeId === "second")).toBe(false);
});

async function pauseJudgeRepairReview(daemon: DaemonHandle) {
  const { run, base, probe } = await startJudgeRepairReview(daemon, {
    judgeRepairPolicy: { maxRounds: 1, exhaustion: "pause" },
  });
  await api(daemon, `${base}/resubmit`, { requestId: "reach-pause", resubmitUnchanged: true });
  await expect.poll(async () => (await probe()).run.currentPhase, { timeout: 40_000 }).toBe("judge_repair_limit");
  const paused = await probe();
  const repair = paused.submissions.find(({ round }) => round === 2)!;
  const stoppedAttempt = paused.attempts.find(({ submissionId, nodeId }) =>
    submissionId === repair.id && nodeId === "first")!;
  expect(stoppedAttempt).toMatchObject({
    state: "completed", verdict: { verdict: "fail" }, output: { judgeRepairPause: 1 },
  });
  expect(repair.status).toBe("running");
  return { run, base, probe, stoppedAttempt };
}

async function restartFromJudgePause(
  daemon: DaemonHandle, runId: string, pausedAttemptId: string, disabledNodes: readonly string[] = [],
) {
  await daemon.shutdown();
  withDaemonDb(daemon, db => {
    expect(db.prepare("SELECT edge_id FROM workflow_edge_receipts WHERE source_attempt_id = ?")
      .all(pausedAttemptId)).toHaveLength(0);
    // Restore the running row from immediately before the pause, or immediately after
    // saving Skip, while the judge still has the completed verdict and pause marker.
    const runWrite = db.prepare(`UPDATE workflow_runs SET status = 'running', current_phase = 'persona_review',
      gate_state_json = NULL, disabled_nodes_json = ?
      WHERE id = ? AND current_phase = 'judge_repair_limit'`)
      .run(disabledNodes.length > 0 ? JSON.stringify(disabledNodes) : null, runId);
    expect(runWrite.changes).toBe(1);
  });
  await daemon.restart();
}

test("a recovered judge pause survives disabling another judge and refuses resubmit before cancellation", async ({
  dashboard, daemon,
}) => {
  const { run, base, probe, stoppedAttempt } = await pauseJudgeRepairReview(daemon);
  await restartFromJudgePause(daemon, run.id, stoppedAttempt.id);
  await expect.poll(async () => (await probe()).run.currentPhase, { timeout: 40_000 }).toBe("judge_repair_limit");
  const recovered = await probe();
  expect(recovered.run.status).toBe("blocked");
  expect(recovered.attempts.filter(({ nodeId }) => nodeId === "first")).toHaveLength(2);
  expect(recovered.attempts.some(({ nodeId }) => nodeId === "second")).toBe(false);
  expect(withDaemonDb(daemon, db => db.prepare("SELECT edge_id FROM workflow_edge_receipts WHERE source_attempt_id = ?")
    .all(stoppedAttempt.id))).toHaveLength(0);

  const { run: afterDisable } = await api<{ run: WorkflowRunDetail["run"] }>(daemon, `${base}/set-nodes-disabled`, {
    requestId: "disable-other-judge", nodeIds: ["second"], disabled: true,
  });
  // Check the write response too. A premature release could block again before the next GET.
  const unchangedPause = {
    status: "blocked", currentPhase: "judge_repair_limit", gateState: { nodeId: "first", maxRounds: 1 },
    disabledNodeIds: ["second"],
  };
  expect(afterDisable).toMatchObject(unchangedPause);
  const heldForSameJudge = await probe();
  expect(heldForSameJudge.run).toMatchObject(unchangedPause);
  expect(heldForSameJudge.receipts.filter(({ sourceAttemptId }) => sourceAttemptId === stoppedAttempt.id)).toHaveLength(0);
  expect(heldForSameJudge.attempts.some(({ nodeId }) => nodeId === "second")).toBe(false);

  const refused = await dashboard.request.post(daemon.baseURL + base + "/resubmit", {
    data: { requestId: "try-to-bypass-pause", resubmitUnchanged: true },
  });
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({
    code: "workflow_run_not_waiting",
    error: "Skip the judge that reached its repair limit or cancel this run.",
  });
  const stillPaused = await probe();
  expect(stillPaused.run).toMatchObject({ status: "blocked", currentPhase: "judge_repair_limit" });
  expect(stillPaused.submissions).toHaveLength(2);

  await api(daemon, `${base}/cancel`, { requestId: "cancel-paused-run" });
  const cancelled = await probe();
  expect(cancelled.run.status).toBe("cancelled");
  expect(cancelled.submissions).toHaveLength(2);
  expect(cancelled.attempts.some(({ nodeId }) => nodeId === "second")).toBe(false);
});

test("restart releases the paused verdict after a saved Skip decision and runs the next judge once", async ({
  daemon,
}) => {
  const { run, probe, stoppedAttempt } = await pauseJudgeRepairReview(daemon);
  await restartFromJudgePause(daemon, run.id, stoppedAttempt.id, ["first"]);
  await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("completed");

  const completed = await probe();
  expect(completed.run.disabledNodeIds).toEqual(["first"]);
  expect(completed.attempts.filter(({ nodeId }) => nodeId === "first")).toHaveLength(2);
  const released = completed.attempts.find(({ id }) => id === stoppedAttempt.id)!;
  expect(released).toMatchObject({
    state: "completed",
    finishedAt: stoppedAttempt.finishedAt,
    verdict: { verdict: "pass" },
    output: { judgeRepairSkip: 1, originalVerdict: stoppedAttempt.verdict },
  });
  expect(released.output).not.toHaveProperty("judgeRepairPause");
  expect(completed.receipts.filter(({ sourceAttemptId }) => sourceAttemptId === stoppedAttempt.id)
    .map(({ edgeId }) => edgeId)).toEqual(["first-pass"]);
  const downstream = completed.attempts.filter(({ nodeId }) => nodeId === "second");
  expect(downstream).toHaveLength(1);
  expect(downstream[0]).toMatchObject({ state: "completed", runner: "claude", verdict: { verdict: "pass" } });
});

test("turning off the judge limit preview keeps an existing binding eligible for ordinary repairs", async ({
  dashboard, daemon,
}) => {
  const judgeRepairPolicy = { maxRounds: 1, exhaustion: "pause" } as const;
  const { base, probe } = await startJudgeRepairReview(daemon, { judgeRepairPolicy });
  expect((await probe()).binding.judgeRepairPolicy).toEqual(judgeRepairPolicy);
  const flag = await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "workflow-judge-repair-limits", enabled: false },
  });
  expect(flag.ok()).toBe(true);

  await api(daemon, `${base}/resubmit`, { requestId: "fail-at-judge-threshold", resubmitUnchanged: true });
  await expect.poll(async () => {
    const detail = await probe();
    return { round: detail.summary.round, status: detail.run.status };
  }, { timeout: 40_000 }).toEqual({ round: 2, status: "waiting_for_session" });
  const waiting = await probe();
  expect(waiting.run.currentPhase).toBe("persona_feedback");
  expect(waiting.binding.judgeRepairPolicy).toEqual(judgeRepairPolicy);
  const repair = waiting.submissions.find(({ round }) => round === 2)!;
  const failure = waiting.attempts.find(({ submissionId, nodeId }) =>
    submissionId === repair.id && nodeId === "first");
  expect(failure).toMatchObject({ state: "completed", verdict: { verdict: "fail" } });
  expect(failure?.output).not.toHaveProperty("judgeRepairPause");
  expect(waiting.attempts.some(({ nodeId }) => nodeId === "second")).toBe(false);

  await api(daemon, `${base}/resubmit`, { requestId: "ordinary-next-repair", resubmitUnchanged: true });
  await expect.poll(async () => {
    const detail = await probe();
    return { round: detail.summary.round, phase: detail.run.currentPhase };
  }, { timeout: 40_000 }).toEqual({ round: 3, phase: "persona_feedback" });
});
