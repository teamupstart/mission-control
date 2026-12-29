import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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

test.use({
  legacyInbox: false,
  daemonEnv: {
    MISSION_INSPECTOR_POLL_MS: "3600000",
    MISSION_PR_POLL_MS: "800",
    MISSION_PUBLICATION_REVISION_BUDGET_MS: "30000",
  },
});

async function screenshot(target: Locator | Page, filename: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("workflow-completed-pr-no-inbox-card");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, filename) });
}

test("post-PR repairs reuse the completed workflow and superseded PR-closed runs show no inbox card", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  const api = async <T>(path: string, body?: unknown, method?: string): Promise<T> => {
    const response = await dashboard.request.fetch(daemon.baseURL + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      data: body,
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()) as T;
  };

  await api("/api/feature-flags", { kind: "flag", id: "workflow-inbox-cards", enabled: true }, "PUT");
  await api("/api/foreman/config", { enabled: true, mode: "dry-run", trackCiFailures: true, autoBacklog: false }, "PUT");
  await api("/api/workflows/config", { liveEnabled: true, repoAllowlist: [daemon.repo] }, "PUT");
  await api("/api/inspector/config", { enabled: true, mode: "live", repoAllowlist: [daemon.repo] }, "PUT");
  await api("/api/worktrees/config", { enabled: false }, "PUT");

  const persona = await api<{ id: string }>("/api/personas", {
    name: "Publication reviewer",
    guidanceMarkdown: "Review the change. E2E_PASS_VERDICT",
  });
  const action = await api<{ id: string }>("/api/session-actions", {
    name: "Publish reviewed change",
    description: "",
    promptMarkdown: "Publish the reviewed change.",
    completion: { kind: "pull_request" },
  });
  const { workflow } = await api<{ workflow: { id: string } }>("/api/workflows", {
    name: "Post-PR latch review",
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

  const task = await api<Task>("/api/tasks", {
    title: "Expire retained ignored files",
    intent: "Expire retained ignored files on the worktree hold clock.",
    repoRoot: daemon.repo,
    kind: "ship",
    agent: "claude",
    runtime: "sdk",
    workflowId: workflow.id,
  });

  const currentTask = async () => (await api<Task[]>("/api/tasks")).find(t => t.id === task.id)!;
  const currentSession = async () => (await api<Session[]>("/api/sessions")).find(s => s.task?.id === task.id);
  await expect.poll(async () => (await currentSession())?.state).toBe("idle");
  const session = (await currentSession())!;
  const cwd = session.cwd!;
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const branch = git("branch", "--show-current");

  writeFileSync(join(cwd, "hold-clock.txt"), "initial implementation\n");
  git("add", "hold-clock.txt");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "Implement hold clock");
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

  const claim = async (summary: string) => {
    const goal = await api<SessionGoal>(`/api/sessions/${session.id}/goal`);
    const cycle = (await currentSession())!.workCycle!;
    return await api<{ runId: string; state: string }>(`/api/sessions/${session.id}/workflow-completion`, {
      completionKind: "prompted",
      marker: cycle.generation.toString(16).padStart(64, "0"),
      expectedWorkCycle: { logicalKey: cycle.logicalKey, generation: cycle.generation },
      expectedIntent: resolvedSessionIntent(goal),
      summary,
      evidenceFingerprint: git("rev-parse", "HEAD"),
    });
  };

  await api(`/api/sessions/${session.id}/goal/accept`, {});
  const accepted = await claim("Initial implementation ready.");
  expect(accepted.state).toBe("started");

  const detail = (id: string) => api<WorkflowRunDetail>(`/api/workflow-runs/${id}`);
  await expect.poll(async () => (await detail(accepted.runId)).deliveries[0]?.state, { timeout: 45_000 }).toBe("delivered");
  const packet = (await detail(accepted.runId)).deliveries[0]!.payload;
  await hook("UserPromptSubmit", { prompt: packet });
  await hook("Stop");

  const url = "https://github.com/acme/mission-e2e/pull/2739";
  const key = "acme/mission-e2e#2739";
  const createdAt = new Date().toISOString();
  configureFixtureGitHubOrigin(daemon.repo, cwd, "acme/mission-e2e");
  const pr = {
    cwd,
    headRepository: "acme/mission-e2e",
    headTreeOid: git("rev-parse", "HEAD^{tree}"),
    number: 2739,
    url,
    headRefName: branch,
    headRefOid: head,
    createdAt,
  };
  writeGhPullRequests(daemon.home, [{ ...pr, state: "OPEN", mergedAt: null }]);
  await hook("PostToolUse", { toolName: "Bash", prCreated: true, prUrl: url, prUrls: [url] });
  await hook("Stop");
  await expect.poll(async () => (await detail(accepted.runId)).run.status, { timeout: 30_000 }).toBe("waiting_for_inspector");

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

  // Push a post-workflow repair commit onto the open PR. Foreman completion must reuse Run 1,
  // never start a second workflow run or raise a workflow inbox card.
  writeFileSync(join(cwd, "hold-clock.txt"), "initial implementation\nci repair commit\n");
  git("add", "hold-clock.txt");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "Fix CI failure on PR");
  const repairHead = git("rev-parse", "HEAD");
  writeGhPullRequests(daemon.home, [{
    ...pr,
    headRefOid: repairHead,
    headTreeOid: git("rev-parse", "HEAD^{tree}"),
    state: "OPEN",
    mergedAt: null,
  }]);
  await hook("PreToolUse", { toolName: "Bash" });
  await hook("Stop");

  const afterRepair = await claim("Pushed CI repair onto the PR.");
  expect(afterRepair).toMatchObject({ runId: accepted.runId, state: "already_claimed" });

  // Seed a legacy follow-on automatic run stranded in blocked/inspector_pr_closed (Round 2)
  // while the PR fixture still reads OPEN to the PR poller, and publish it into the live
  // Registry BEFORE flipping the PR fixture to MERGED so the 800 ms PR poll cannot settle the
  // task before the stranded run is visible in memory.
  const completedDetail = await detail(accepted.runId);
  const strandedRunId = randomUUID();
  const strandedSubId = randomUUID();
  const now = Date.now();
  const mergedAt = new Date().toISOString();
  withDaemonDb(daemon, db => {
    db.prepare(`UPDATE inspector_prs SET state = 'closed', observed_state = 'MERGED',
      observed_head_sha = ?, observed_at = ?, merged_at = ? WHERE key = ?`).run(repairHead, now, Date.parse(mergedAt), key);
    db.prepare(
      `INSERT INTO workflow_runs (
         id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
         trigger_source, trigger_key, inspector_pr_key, inspector_head_sha,
         gate_state_json, started_at, updated_at, completed_at, intent_json
       ) VALUES (?, ?, ?, 'blocked', 'inspector_pr_closed', 20, 'foreman', ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(
      strandedRunId,
      completedDetail.run.bindingId,
      completedDetail.run.workflowVersionId,
      `foreman:${completedDetail.run.bindingId}:prompted:stranded-round-2`,
      key,
      repairHead,
      JSON.stringify({
        prKey: key,
        prUrl: url,
        targetHeadSha: repairHead,
        failedHeadSha: null,
        enteredAt: now - 10_000,
        lastObservedAt: now - 5_000,
        observedHeadSha: repairHead,
        reviewPosture: "live",
        waitReason: "pr_closed",
        findingFingerprints: [],
      }),
      now - 20_000,
      now - 5_000,
    );
    db.prepare(
      `INSERT INTO workflow_submissions (
         id, run_id, round, segment, mode, status, trigger_source, trigger_key,
         context_json, evidence_json, evidence_fingerprint, created_at, updated_at, completed_at
       ) VALUES (?, ?, 2, 0, 'full_workflow', 'completed', 'foreman', ?, '{}', '{}', 'fp-2', ?, ?, ?)`,
    ).run(strandedSubId, strandedRunId, `foreman:${completedDetail.run.bindingId}:prompted:stranded-round-2`, now - 15_000, now - 10_000, now - 10_000);
  });

  // Publish the SQL-seeded stranded run through the live manager while the PR poller still sees
  // OPEN. Even while a local hold (persona directive) is active on the superseded run, the
  // Workflow Inbox card must remain suppressed and the run must stay blocked.
  await api(`/api/workflow-runs/${strandedRunId}/set-persona-directive`, {
    nodeId: "review",
    requestId: "publish-stranded-run",
    feedback: "publish seeded run for inbox check",
  });
  await expect.poll(async () => (await detail(strandedRunId)).summary.attention ?? null).toBe(null);
  expect((await detail(strandedRunId)).run.status).toBe("blocked");
  await api(`/api/workflow-runs/${strandedRunId}/remove-persona-directive`, {
    nodeId: "review",
    requestId: "clear-publish-stranded-run",
  });
  await expect.poll(async () => (await detail(strandedRunId)).summary.attention ?? null).toBe(null);
  expect((await detail(strandedRunId)).run.status).toBe("blocked");

  // Only after the stranded run is published in memory do we flip the PR fixture to MERGED.
  writeGhPullRequests(daemon.home, [{
    ...pr,
    headRefOid: repairHead,
    headTreeOid: git("rev-parse", "HEAD^{tree}"),
    state: "MERGED",
    mergedAt,
  }]);

  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await expect(dashboard.getByRole("button", { name: /^Inbox, 0 to answer/ })).toBeVisible();
  await dashboard.getByRole("button", { name: /^Inbox, 0 to answer/ }).click();
  const inbox = dashboard.getByRole("dialog");
  await expect(inbox).toBeVisible();
  await expect(inbox.getByRole("region", { name: /Workflow run:/ })).toHaveCount(0);
  await expect(inbox.getByText("PR closed")).toHaveCount(0);
  await screenshot(dashboard, "inbox-no-pr-closed-card.png");

  // Also verify recheck settles the legacy stranded run as superseded and lets the merged task settle.
  await expect.poll(async () => (await currentSession())?.prState).toBe("merged");
  expect((await currentTask()).status).toBe("running");
  await api(`/api/workflow-runs/${strandedRunId}/recheck-inspector`, { requestId: "clear-superseded-run" });
  await expect.poll(async () => (await detail(strandedRunId)).run.status, { timeout: 30_000 }).toBe("cancelled");
  expect((await detail(strandedRunId)).run.currentPhase).toBe("superseded_by_completed_pr");
  await expect.poll(async () => (await currentTask()).status, { timeout: 30_000 }).toBe("done");
});
