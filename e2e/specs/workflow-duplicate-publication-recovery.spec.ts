import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { resolvedSessionIntent } from "../../src/shared/goal.ts";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import type { Session, SessionGoal, Task } from "../../src/shared/types.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { configureFixtureGitHubOrigin, writeGhPullRequests } from "../fixtures/fake-agents.ts";
import { expect, test } from "../fixtures/test.ts";

// The publication comparison behind "already claimed" and Check again is bounded by a 500 ms wall-clock budget, and a
// miss silently starts a fresh run or holds the recovery, so on a loaded runner this spec failed intermittently at those
// two steps (a run that should have been `already_claimed` came back `started`). The assertions are unchanged; the
// daemon is given a budget no busy machine misses. Production keeps the 500 ms default.
test.use({ daemonEnv: { MISSION_INSPECTOR_POLL_MS: "3600000", MISSION_PR_POLL_MS: "800", MISSION_PUBLICATION_REVISION_BUDGET_MS: "30000" } });

async function screenshot(target: Locator | Page, filename: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("workflow-duplicate-publication-recovery");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, filename) });
}

test("Check again completes an eligible duplicate and settles its merged task", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const api = async <T>(path: string, body?: unknown, method?: string): Promise<T> => {
    const response = await dashboard.request.fetch(daemon.baseURL + path, {
      method: method ?? (body === undefined ? "GET" : "POST"), data: body,
    });
    expect(response.ok(), await response.text()).toBe(true);
    return await response.json() as T;
  };
  await api("/api/foreman/config", { enabled: true, mode: "dry-run", trackCiFailures: true, autoBacklog: false }, "PUT");
  await api("/api/workflows/config", { liveEnabled: true, repoAllowlist: [daemon.repo] }, "PUT");
  await api("/api/inspector/config", { enabled: true, mode: "live", repoAllowlist: [daemon.repo] }, "PUT");
  const persona = await api<{ id: string }>("/api/personas", {
    name: "Publication reviewer", guidanceMarkdown: "Review the queued change. E2E_PASS_VERDICT",
  });
  const action = await api<{ id: string }>("/api/session-actions", {
    name: "Publish reviewed change", description: "", promptMarkdown: "Publish the reviewed change.",
    completion: { kind: "pull_request" },
  });
  const { workflow } = await api<{ workflow: { id: string } }>("/api/workflows", {
    name: "Publication review",
    completionPolicy: { kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" },
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "review", kind: "persona", personaId: persona.id, position: { x: 220, y: 0 } },
        { id: "publish", kind: "session_action", sessionActionId: action.id, position: { x: 440, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 660, y: 0 } },
      ],
      edges: [
        { id: "submit", source: "session", sourcePort: "submitted", target: "review", targetPort: "activate" },
        { id: "pass", source: "review", sourcePort: "pass", target: "publish", targetPort: "activate" },
        { id: "fail", source: "review", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        { id: "published", source: "publish", sourcePort: "complete", target: "end", targetPort: "terminal" },
      ],
    },
  });
  await api(`/api/workflows/${workflow.id}/publish`, { expectedDraftRevision: 1 });
  // A branch-owning task is eligible. Use the fixture's named Git worktree at dispatch.
  await api("/api/worktrees/config", { enabled: false }, "PUT");
  const task = await api<Task>("/api/tasks", {
    title: "Queue fix", intent: "Fix the queue and publish the reviewed change.", repoRoot: daemon.repo,
    kind: "bugfix", agent: "claude", runtime: "sdk", workflowId: workflow.id,
  });
  const currentTask = async () => (await api<Task[]>("/api/tasks")).find(t => t.id === task.id)!;
  const currentSession = async () => (await api<Session[]>("/api/sessions")).find(s => s.task?.id === task.id);
  await expect.poll(async () => (await currentSession())?.state).toBe("idle");
  const session = (await currentSession())!;
  const cwd = session.cwd!;
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const branch = git("branch", "--show-current");
  expect((await currentTask()).branch).toBe(branch);
  writeFileSync(join(cwd, "queue.txt"), "Queue fix\n");
  git("add", "queue.txt");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "Fix the queue");
  const head = git("rev-parse", "HEAD");
  const hook = async (name: string, fields = {}) => {
    const result = await dashboard.request.post(daemon.baseURL + "/hooks/" + name, {
      headers: { "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
      data: { agent: session.agent, sessionId: session.agentSessionId, cwd, env: {}, ...fields },
    });
    expect(result.status(), await result.text()).toBe(204);
  };
  await hook("PreToolUse", { toolName: "Bash" });
  await hook("Stop");
  const claim = async () => {
    const goal = await api<SessionGoal>(`/api/sessions/${session.id}/goal`);
    const cycle = (await currentSession())!.workCycle!;
    return await api<{ runId: string; state: string }>(`/api/sessions/${session.id}/workflow-completion`, {
      completionKind: "prompted", marker: cycle.generation.toString(16).padStart(64, "0"),
      expectedWorkCycle: { logicalKey: cycle.logicalKey, generation: cycle.generation },
      expectedIntent: resolvedSessionIntent(goal),
      summary: "The queue change is ready.", evidenceFingerprint: head,
    });
  };
  await api(`/api/sessions/${session.id}/goal/accept`, {});
  const accepted = await claim();
  expect(accepted.state).toBe("started");
  const detail = (id: string) => api<WorkflowRunDetail>(`/api/workflow-runs/${id}`);
  const awaitPublication = async (id: string) => {
    await expect.poll(async () => (await detail(id)).deliveries[0]?.state, { timeout: 45_000 }).toBe("delivered");
    const packet = (await detail(id)).deliveries[0]!.payload;
    expect(packet).toContain("Workflow pull request CI follow-through");
    await hook("UserPromptSubmit", { prompt: packet });
    await hook("Stop");
  };
  await awaitPublication(accepted.runId);
  const url = "https://github.com/acme/mission-e2e/pull/1809";
  const key = "acme/mission-e2e#1809";
  const createdAt = new Date().toISOString();
  configureFixtureGitHubOrigin(daemon.repo, cwd, "acme/mission-e2e");
  const pr = { cwd, headRepository: "acme/mission-e2e", headTreeOid: git("rev-parse", "HEAD^{tree}"), number: 1809, url, headRefName: branch, headRefOid: head, createdAt };
  writeGhPullRequests(daemon.home, [{ ...pr, state: "OPEN", mergedAt: null }]);
  await hook("PostToolUse", { toolName: "Bash", prCreated: true, prUrl: url, prUrls: [url] });
  await hook("Stop");
  await expect.poll(async () => (await detail(accepted.runId)).run.status, { timeout: 30_000 }).toBe("waiting_for_inspector");
  // Stand in for the earlier Inspector review of this exact commit in the disposable daemon.
  withDaemonDb(daemon, db => {
    const observedAt = Date.now();
    expect(db.prepare(`UPDATE inspector_prs SET state = 'open', observed_state = 'OPEN',
      head_sha = ?, observed_head_sha = ?, clean_review_head_sha = ?, review_complete = 1,
      round = 1, last_attempt_sha = ?, review_posture = 'live', head_ref_name = ?, observed_at = ?, last_reviewed_at = ? WHERE key = ?`)
      .run(head, head, head, head, branch, observedAt, observedAt, key).changes).toBe(1);
    db.prepare(`UPDATE workflow_runs SET gate_state_json = json_set(gate_state_json,
      '$.observedHeadSha', ?, '$.lastObservedAt', CAST(? AS INTEGER), '$.reviewPosture', 'live') WHERE id = ?`)
      .run(head, observedAt, accepted.runId);
  });
  await api(`/api/workflow-runs/${accepted.runId}/recheck-inspector`, { requestId: "observe-accepted-review" });
  await expect.poll(async () => (await detail(accepted.runId)).run.status, { timeout: 30_000 }).toBe("completed");
  // Later claims on the task's open PR reuse the completed run even after raw evidence is
  // pruned or repair commits land on the PR - never starting a duplicate automatic workflow.
  expect(await claim()).toMatchObject({ runId: accepted.runId, state: "already_claimed" });
  await hook("PreToolUse", { toolName: "Bash" });
  await hook("Stop");
  const setPruned = (at: number | null) => withDaemonDb(daemon, db =>
    db.prepare("UPDATE workflow_runs SET evidence_pruned_at = ? WHERE id = ?").run(at, accepted.runId));
  setPruned(Date.now());
  const latched = await claim().finally(() => setPruned(null));
  expect(latched).toMatchObject({ runId: accepted.runId, state: "already_claimed" });

  // Seed a legacy follow-on automatic run stranded in blocked/inspector_pr_closed (created
  // before this fix) and verify Check again cancels it as superseded and settles the merged task.
  const acceptedDetail = await detail(accepted.runId);
  const duplicateRunId = "00000000-0000-4000-8000-000000001809";
  const now = Date.now();
  const mergedAt = new Date().toISOString();
  writeGhPullRequests(daemon.home, [{ ...pr, state: "MERGED", mergedAt, checkRollupState: "SUCCESS" }]);
  withDaemonDb(daemon, db => {
    db.prepare(
      `INSERT INTO workflow_runs (
         id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
         trigger_source, trigger_key, inspector_pr_key, inspector_head_sha,
         gate_state_json, started_at, updated_at, completed_at, intent_json
       ) VALUES (?, ?, ?, 'blocked', 'inspector_pr_closed', 5, 'foreman', ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(
      duplicateRunId,
      acceptedDetail.run.bindingId,
      acceptedDetail.run.workflowVersionId,
      `foreman:${acceptedDetail.run.bindingId}:prompted:legacy-duplicate`,
      key,
      head,
      JSON.stringify({
        prKey: key,
        prUrl: url,
        targetHeadSha: head,
        failedHeadSha: null,
        enteredAt: now - 10_000,
        lastObservedAt: now - 5_000,
        observedHeadSha: head,
        reviewPosture: "live",
        waitReason: "pr_closed",
        findingFingerprints: [],
      }),
      now - 20_000,
      now - 5_000,
    );
    db.prepare(`UPDATE inspector_prs SET state = 'closed', observed_state = 'MERGED',
      observed_at = ?, merged_at = ? WHERE key = ?`).run(now, Date.parse(mergedAt), key);
  });
  await api(`/api/workflow-runs/${duplicateRunId}/set-persona-directive`, {
    nodeId: "review", requestId: "publish-legacy-duplicate", feedback: "hold seeded duplicate for operator review",
  });
  await expect.poll(async () => (await currentSession())?.prState).toBe("merged");
  expect((await currentTask()).status).toBe("running");

  // While an operator directive holds the run, Check again must keep the run Blocked and the merged task running.
  await dashboard.goto(`${daemon.baseURL}/#/runs/${duplicateRunId}`);
  const header = dashboard.locator("header.wf-run-head");
  await expect(header.getByText("Blocked", { exact: true })).toBeVisible();
  await header.getByRole("button", { name: "Check again" }).click();
  await expect.poll(async () => (await detail(duplicateRunId)).events.some(e => e.kind === "duplicate_publication_recovery_held"), { timeout: 30_000 }).toBe(true);
  await expect(header.getByText("Blocked", { exact: true })).toBeVisible();
  expect((await currentTask()).status).toBe("running");

  // Clearing the hold lets Check again cancel the superseded run and settle the merged task.
  await api(`/api/workflow-runs/${duplicateRunId}/remove-persona-directive`, {
    nodeId: "review", requestId: "release-legacy-duplicate-hold",
  });
  await header.getByRole("button", { name: "Check again" }).click();
  await expect(header.getByText("Cancelled", { exact: true })).toBeVisible();
  const superseded = await detail(duplicateRunId);
  expect(superseded.run.status).toBe("cancelled");
  expect(superseded.run.currentPhase).toBe("superseded_by_completed_pr");
  expect(superseded.events.filter(e => e.kind === "workflow_run_superseded_by_completed_pr")).toMatchObject([
    { payload: { priorRunId: accepted.runId, prKey: key } },
  ]);
  await expect.poll(async () => (await currentTask()).status).toBe("done");
  await header.scrollIntoViewIfNeeded();
  await dashboard.mouse.move(0, 0);
  await screenshot(dashboard, "superseded-run.png");
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  const sitrep = dashboard.getByRole("dialog", { name: "Sitrep" });
  await expect(async () => {
    await dashboard.keyboard.press("Shift+P");
    await expect(sitrep).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 15_000 });
  const outcome = sitrep.locator(".report-row").filter({ has: dashboard.getByText(task.title, { exact: true }) });
  await expect(outcome.getByText("done", { exact: true })).toBeVisible();
  await expect(outcome.getByRole("link", { name: /merged/ })).toHaveAttribute("href", url);
  await screenshot(sitrep, "settled-task.png");
});
