import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { WorkflowCommandView, WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";

test.use({ daemonEnv: { OPENAI_API_KEY: "fixture", ANTHROPIC_API_KEY: "fixture" } });

async function api<T>(
  daemon: DaemonHandle,
  path: string,
  data?: unknown,
  method = data === undefined ? "GET" : "POST",
): Promise<T> {
  const response = await fetch(daemon.baseURL + path, {
    method,
    ...(data === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
  });
  expect(response.ok, `${path} ${response.status}`).toBe(true);
  return response.json();
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function capture(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const prefix = process.env.MC_E2E_EVIDENCE_PREFIX ? `${process.env.MC_E2E_EVIDENCE_PREFIX}-` : "";
  const directory = artifactsDir("local-inspector-status");
  mkdirSync(directory, { recursive: true });
  await target.screenshot({ path: join(directory, `${prefix}${name}.png`) });
}

async function setFlag(daemon: DaemonHandle, id: string, enabled: boolean): Promise<void> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");
}

async function dispatchIdleSession(page: Page, daemon: DaemonHandle, marker: string): Promise<{ id: string; cwd: string }> {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(`Verify workflow status labels. ${marker}`);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let session: { id: string; cwd: string; state: string } | undefined;
  await expect.poll(async () => {
    session = (await api<Array<NonNullable<typeof session>>>(daemon, "/api/sessions")).find(
      (candidate) => candidate.state === "idle",
    );
    return Boolean(session);
  }).toBe(true);
  return { id: session!.id, cwd: session!.cwd };
}

const INSPECTOR_GRAPH = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "inspect", kind: "check", slot: "inspector", position: { x: 200, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 400, y: 0 } },
  ],
  edges: [
    { id: "submit", source: "session", sourcePort: "submitted", target: "inspect", targetPort: "activate" },
    { id: "pass", source: "inspect", sourcePort: "pass", target: "end", targetPort: "terminal" },
    { id: "repair", source: "inspect", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
  ],
};

async function startLocalInspectorRun(
  page: Page,
  daemon: DaemonHandle,
  options: { marker?: string; allowCommands?: boolean; recovery?: boolean; retainReport?: boolean; workflowName: string },
): Promise<{ runId: string; sessionId: string }> {
  await setFlag(daemon, "local-inspector-opt-in", true);
  if (options.recovery) await setFlag(daemon, "local-inspector-recovery", true);
  await api(daemon, "/api/inspector/config", {
    enabled: true,
    localReview: true,
    runner: "codex",
    model: "gpt-5.6-sol",
  }, "PUT");
  await api(daemon, "/api/workflows/config", {
    liveEnabled: true,
    checksEnabled: true,
    repoAllowlist: options.allowCommands === false ? [] : [daemon.repo],
    defaultWorkflowId: null,
    checkCommands: [],
  }, "PUT");
  const command = await api<WorkflowCommandView>(daemon, "/api/workflow-commands/inspector");
  await api(daemon, "/api/workflow-commands/inspector", {
    ...command,
    expectedRevision: command.revision,
    maxRuns: 2,
    onBudgetExhausted: "block",
  }, "PUT");

  const session = await dispatchIdleSession(page, daemon, options.marker ?? "");
  writeFileSync(join(session.cwd, "submitted.txt"), "submitted placeholder\n");
  if (options.retainReport) {
    // The retained local report is in the sealed worktree but outside publication.
    mkdirSync(join(session.cwd, "docs/reports/result"), { recursive: true });
    writeFileSync(join(session.cwd, "docs/reports/result/report.html"), "<!doctype html><title>Report</title>");
  }
  git(daemon.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  const { workflow } = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: options.workflowName,
    draft: INSPECTOR_GRAPH,
  });
  const { version } = await api<{ version: { id: string } }>(
    daemon,
    `/api/workflows/${workflow.id}/publish`,
    { expectedDraftRevision: 1 },
  );
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: version.id,
    sessionId: session.id,
    deliveryMode: "preview",
    maxRepairRounds: 2,
  });
  const { run } = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: `status-${options.workflowName}` },
  );
  return { runId: run.id, sessionId: session.id };
}

test("Local Inspector blocking findings read Changes requested across Runs, Worklist, Ladder, Board, and Stage Ledger", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(120_000);
  const workflowName = "Local Inspector findings status";
  const { runId } = await startLocalInspectorRun(dashboard, daemon, {
    marker: "E2E_LOCAL_INSPECTOR_OPTIONAL_GUIDANCE",
    workflowName,
  });
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect.poll(
    async () => (await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`)).run.status,
    { timeout: 30_000 },
  ).toBe("waiting_for_session");

  // 1. Runs page: pipeline stage header, member chip, worklist rail row, and CheckCard.
  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const stage = dashboard.locator(".wf-pipeline-stage").filter({ hasText: "Command · Local Inspector" });
  await expect(stage).toBeVisible();
  const card = dashboard.getByRole("article").filter({ hasText: "Reviewed the submitted worktree with read-only repository access." });
  await expect(card).toBeVisible();
  await dashboard.mouse.move(0, 0);
  await capture(dashboard, "runs-local-inspector-findings");

  await expect(stage.locator(".wf-pipeline-stage-head .wf-pipeline-status")).toHaveText("Changes requested");
  await expect(stage.locator(".wf-pipeline-reviewer .wf-pipeline-status")).toHaveText("Changes requested");
  const worklistRow = dashboard.locator(".wf-run-worklist-row").filter({ hasText: "Command · inspector" });
  await expect(worklistRow.locator(".workflow-chip")).toHaveText("Changes requested");
  await expect(card.locator(".wf-run-card-head .workflow-chip")).toHaveText("Changes requested");

  // 2. Session Workflows tab ladder.
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await dashboard.reload();
  const rail = dashboard.getByRole("navigation", { name: "Sessions" });
  await expect(rail).toBeVisible();
  await rail.locator("button.rail-row").first().click();
  await dashboard.getByRole("tablist", { name: "Session detail" }).getByRole("tab", { name: /Workflows$/ }).click();
  const ladder = dashboard.getByRole("region", { name: `${workflowName} workflow stages` });
  await expect(ladder).toBeVisible();
  await capture(ladder, "ladder-local-inspector-findings");
  const rung = ladder.locator("li.wf-ladder-rung").filter({ hasText: "Command · Local Inspector" });
  await expect(rung.locator(".wf-ladder-state")).toHaveText("Changes requested");
  await expect(rung.locator(".wf-ladder-member-state")).toHaveText("Changes requested");

  // 3. Board peek.
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await dashboard.reload();
  const peek = dashboard.locator(".wf-tile-peek").filter({ hasText: workflowName });
  await expect(peek).toBeVisible();
  await capture(peek, "board-peek-local-inspector-findings");
  await expect(peek).toContainText("Changes requested");

  // 4. Stage ledger projection via dashboard request (used by Inbox Stage Ledger and headless cards).
  await setFlag(daemon, "workflow-inbox-cards", true);
  await setFlag(daemon, "workflow-inbox-stage-ledger", true);
  await expect.poll(async () => {
    const ledgerDetail = await dashboard.evaluate(async (id) => {
      const res = await fetch(`/api/workflow-runs/${encodeURIComponent(id)}?inbox=stage-ledger`);
      return res.json() as Promise<WorkflowRunDetail>;
    }, runId);
    return {
      stageStatus: ledgerDetail.stageLedger?.stages[0]?.status ?? null,
      memberStatus: ledgerDetail.stageLedger?.stages[0]?.members[0]?.status ?? null,
      reason: ledgerDetail.stageLedger?.stages[0]?.members[0]?.failure?.reason ?? null,
    };
  }, { timeout: 20_000 }).toEqual({
    stageStatus: "Changes requested",
    memberStatus: "Changes requested",
    reason: "judge_finding",
  });
});

test("Local Inspector needing more evidence reads Changes requested", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  const workflowName = "Local Inspector evidence status";
  const { runId } = await startLocalInspectorRun(dashboard, daemon, {
    marker: "E2E_RECOVERY_GAP",
    recovery: true,
    workflowName,
  });
  writeFileSync(join(daemon.home, "repository-review-ready"), "ready");
  await expect.poll(
    async () => (await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`)).run.status,
    { timeout: 60_000 },
  ).toBe("waiting_for_session");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const stage = dashboard.locator(".wf-pipeline-stage").filter({ hasText: "Command · Local Inspector" });
  await expect(stage).toBeVisible();
  const card = dashboard.getByRole("article").filter({ hasText: "Local Inspector needs more evidence from the implementing session." });
  await expect(card).toBeVisible();
  await dashboard.mouse.move(0, 0);
  await capture(dashboard, "runs-local-inspector-evidence");

  await expect(stage.locator(".wf-pipeline-stage-head .wf-pipeline-status")).toHaveText("Changes requested");
  await expect(stage.locator(".wf-pipeline-reviewer .wf-pipeline-status")).toHaveText("Changes requested");
  const worklistRow = dashboard.locator(".wf-run-worklist-row").filter({ hasText: "Command · inspector" });
  await expect(worklistRow.locator(".workflow-chip")).toHaveText("Changes requested");
  await expect(card.locator(".wf-run-card-head .workflow-chip")).toHaveText("Changes requested");
});

test("Local Inspector genuine review error still reads as a failure", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  const workflowName = "Local Inspector error status";
  const { runId } = await startLocalInspectorRun(dashboard, daemon, {
    allowCommands: false,
    workflowName,
  });
  await expect.poll(
    async () => (await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`)).run.currentPhase,
    { timeout: 30_000 },
  ).toBe("command_action_required");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const stage = dashboard.locator(".wf-pipeline-stage").filter({ hasText: "Command · Local Inspector" });
  await expect(stage).toBeVisible();
  await dashboard.mouse.move(0, 0);
  await capture(dashboard, "runs-local-inspector-error");

  await expect(stage.locator(".wf-pipeline-stage-head .wf-pipeline-status")).toHaveText("Failed");
  await expect(stage.locator(".wf-pipeline-reviewer .wf-pipeline-status")).toHaveText("Command failed to run");
  const worklistRow = dashboard.locator(".wf-run-worklist-row").filter({ hasText: "Command · Local Inspector" });
  await expect(worklistRow.locator(".workflow-chip")).toHaveText("Command failed to run");
});

test("Persona change requests fold stage header to Changes requested, while failing Commands and mixed stages fold to Failed", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(120_000);
  await api(daemon, "/api/workflows/config", {
    liveEnabled: true,
    checksEnabled: true,
    repoAllowlist: [daemon.repo],
    defaultWorkflowId: null,
    checkCommands: [{
      repoRoot: daemon.repo,
      slot: "test",
      command: ["sh", "-c", "echo 'failing test check' 1>&2; exit 2"],
    }],
  }, "PUT");

  const session = await dispatchIdleSession(dashboard, daemon, "stage fold fixture");
  const failingPersona = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Strict Reviewer",
    guidanceMarkdown: "# Strict Reviewer\n\nE2E_FAIL_VERDICT",
  });
  const passingPersona = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Passing Reviewer",
    guidanceMarkdown: "# Passing Reviewer\n\nE2E_PASS_VERDICT",
  });

  // Case A: Persona-only stage where one requests changes and one passes -> stage header reads "Changes requested".
  const personaWorkflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Persona stage fold",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "p-fail", kind: "persona", personaId: failingPersona.id, position: { x: 200, y: 0 } },
        { id: "p-pass", kind: "persona", personaId: passingPersona.id, position: { x: 200, y: 120 } },
        { id: "join", kind: "all_pass", position: { x: 400, y: 60 } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 600, y: 60 } },
      ],
      edges: [
        { id: "e1", source: "session", sourcePort: "submitted", target: "p-fail", targetPort: "activate" },
        { id: "e2", source: "session", sourcePort: "submitted", target: "p-pass", targetPort: "activate" },
        { id: "e3", source: "p-fail", sourcePort: "pass", target: "join", targetPort: "result" },
        { id: "e4", source: "p-fail", sourcePort: "fail", target: "join", targetPort: "result" },
        { id: "e5", source: "p-pass", sourcePort: "pass", target: "join", targetPort: "result" },
        { id: "e6", source: "p-pass", sourcePort: "fail", target: "join", targetPort: "result" },
        { id: "e7", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "e8", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  const personaVer = await api<{ version: { id: string } }>(
    daemon,
    `/api/workflows/${personaWorkflow.workflow.id}/publish`,
    { expectedDraftRevision: 1 },
  );
  const personaBinding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: personaVer.version.id,
    sessionId: session.id,
    deliveryMode: "preview",
    maxRepairRounds: 2,
  });
  const personaRun = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${personaBinding.id}/submit`,
    { requestId: "persona-stage-fold" },
  );
  await expect.poll(
    async () => (await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${personaRun.run.id}`)).run.status,
    { timeout: 40_000 },
  ).toBe("waiting_for_session");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${personaRun.run.id}`);
  const personaStage = dashboard.locator(".wf-pipeline-stage").first();
  await expect(personaStage).toBeVisible();
  await dashboard.mouse.move(0, 0);
  await capture(personaStage, "runs-persona-stage-fold");
  await expect(personaStage.locator(".wf-pipeline-stage-head .wf-pipeline-status")).toHaveText("Changes requested");
  await expect(
    personaStage.locator(".wf-pipeline-reviewer").filter({ hasText: "Strict Reviewer" }).locator(".wf-pipeline-status"),
  ).toHaveText("Changes requested");
  await expect(
    personaStage.locator(".wf-pipeline-reviewer").filter({ hasText: "Passing Reviewer" }).locator(".wf-pipeline-status"),
  ).toHaveText("Passed");

  // Cancel the first run and unbind before binding the second workflow to the same session.
  await api(daemon, `/api/workflow-runs/${personaRun.run.id}/cancel`, { requestId: "cancel-persona-stage" });
  await api(daemon, `/api/workflow-bindings/${personaBinding.id}`, undefined, "DELETE");

  // Case B: Mixed stage with Persona change request + failing test Command -> test reads "Failed" and stage header folds to "Failed".
  const mixedWorkflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Mixed stage fold",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "p-fail", kind: "persona", personaId: failingPersona.id, position: { x: 200, y: 0 } },
        { id: "c-test", kind: "check", slot: "test", position: { x: 200, y: 120 } },
        { id: "join", kind: "all_pass", position: { x: 400, y: 60 } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 600, y: 60 } },
      ],
      edges: [
        { id: "e1", source: "session", sourcePort: "submitted", target: "p-fail", targetPort: "activate" },
        { id: "e2", source: "session", sourcePort: "submitted", target: "c-test", targetPort: "activate" },
        { id: "e3", source: "p-fail", sourcePort: "pass", target: "join", targetPort: "result" },
        { id: "e4", source: "p-fail", sourcePort: "fail", target: "join", targetPort: "result" },
        { id: "e5", source: "c-test", sourcePort: "pass", target: "join", targetPort: "result" },
        { id: "e6", source: "c-test", sourcePort: "fail", target: "join", targetPort: "result" },
        { id: "e7", source: "join", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "e8", source: "join", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  const mixedVer = await api<{ version: { id: string } }>(
    daemon,
    `/api/workflows/${mixedWorkflow.workflow.id}/publish`,
    { expectedDraftRevision: 1 },
  );
  const mixedBinding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: mixedVer.version.id,
    sessionId: session.id,
    deliveryMode: "preview",
    maxRepairRounds: 2,
  });
  const mixedRun = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${mixedBinding.id}/submit`,
    { requestId: "mixed-stage-fold" },
  );
  await expect.poll(
    async () => (await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${mixedRun.run.id}`)).run.status,
    { timeout: 40_000 },
  ).toBe("waiting_for_session");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${mixedRun.run.id}`);
  const mixedStage = dashboard.locator(".wf-pipeline-stage").first();
  await expect(mixedStage).toBeVisible();
  await dashboard.mouse.move(0, 0);
  await capture(mixedStage, "runs-mixed-stage-fold");
  await expect(mixedStage.locator(".wf-pipeline-stage-head .wf-pipeline-status")).toHaveText("Failed");
  await expect(
    mixedStage.locator(".wf-pipeline-reviewer").filter({ hasText: "Strict Reviewer" }).locator(".wf-pipeline-status"),
  ).toHaveText("Changes requested");
  await expect(
    mixedStage.locator(".wf-pipeline-reviewer").filter({ hasText: "test" }).locator(".wf-pipeline-status"),
  ).toHaveText("Failed");
});

test("Runs names the snapshot check and explains an unsent note after one Inspector refresh", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  await setFlag(daemon, "workflow-session-recovery", false);
  const { runId } = await startLocalInspectorRun(dashboard, daemon, {
    workflowName: "Snapshot refusal", recovery: true, retainReport: true,
  });
  await expect.poll(async () => {
    const detail = await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
    return [detail.summary.round, detail.run.currentPhase];
  }, { timeout: 30_000 }).toEqual([2, "command_action_required"]);
  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const card = dashboard.getByRole("article").filter({ hasText: /Check publication_tree failed/ });
  await expect(card).toContainText(/Gap [a-f0-9]{12}/);
  await expect(card).toContainText("session recovery is disabled");
  await capture(card, "snapshot-refusal");
});
