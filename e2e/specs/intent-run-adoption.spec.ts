import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

// A workflow run in progress reviews the intent the operator approved (docs/plans/editable-intent,
// phase 3), behind the `editable-intent` preview. Round 1 leaves one judge passed and one failed.
// The operator edits the intent in the Intent tab: the run takes it, the Runs page lists the
// adoption, and the next round runs every judge again. A change the classifier makes with no click
// leaves the run behind: the Intent tab and the Runs page say so, and **Apply to this run** adopts
// it. Every model call is the fixture CLI.

const EVIDENCE = artifactsDir("intent-run-adoption");
const OBJECTIVE = "Hold a session for review";
const EDITED = "Hold a session for review and keep its judges honest";
const AMEND = "E2E_AMEND_EXTEND also write the changelog";
test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20" } });

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return await response.json() as T;
}

async function shoot(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
}

interface Goal { objective: string | null; objectiveVersion: number }

/** Wait for every queued turn to finish, so the next instruction starts from a quiet session. */
async function settled(daemon: DaemonHandle, sessionId: string): Promise<void> {
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string; pendingTurns: unknown[] }>>(daemon, "/api/sessions");
    const session = sessions.find((item) => item.id === sessionId)!;
    const row = withDaemonDb(daemon, (db) =>
      db.prepare("SELECT turn_in_progress FROM sdk_sessions WHERE id = ?").get(sessionId)) as { turn_in_progress: number } | undefined;
    return session.state === "idle" && session.pendingTurns.length === 0 && (row?.turn_in_progress ?? 0) === 0;
  }, { message: "the session should finish its turns" }).toBe(true);
}

test("an approved intent reaches the live run, and one made with no click waits for Apply to this run", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1600, height: 1100 });
  const flag = await dashboard.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "editable-intent", enabled: true },
  });
  expect(flag.ok()).toBe(true);
  await api(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Intent run adoption", intent: OBJECTIVE, agent: "claude", workflowId: null,
  });
  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    sessionId = sessions[0]?.id ?? "";
    return sessions[0]?.state;
  }).toBe("idle");
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`)).objectiveVersion,
    { message: "the opening instruction should become the intent" }).toBe(1);
  await settled(daemon, sessionId);

  // Round 1: the first judge passes, the second fails.
  const first = await api<{ id: string }>(daemon, "/api/personas", {
    name: "First judge", guidanceMarkdown: "# First judge\n\nE2E_PASS_VERDICT",
  });
  const second = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Second judge", guidanceMarkdown: "# Second judge\n\nE2E_FAIL_VERDICT",
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Intent adoption review",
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
  const published = await api<{ version: { id: string } }>(daemon, `/api/workflows/${workflow.workflow.id}/publish`, { expectedDraftRevision: 1 });
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id, sessionId, deliveryMode: "preview", triggerMode: "manual",
  });
  const { run } = await api<WorkflowRunDetail>(daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "round-1" });
  const probe = () => api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${run.id}`);
  await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("waiting_for_session");

  // The operator edits the intent in the session's Intent tab.
  await dashboard.goto(`${daemon.baseURL}/`);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");
  const tabs = detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab");
  await tabs.nth(1).click();
  const runs = detail.getByRole("region", { name: "Workflow runs" });
  const banner = runs.getByRole("status");
  await expect(banner).toContainText("Intent adoption review reviews version 1, the current intent.");
  await expect(runs.getByRole("button", { name: "Apply to this run" })).toHaveCount(0);
  const intent = detail.getByRole("region", { name: "Intent" });
  await intent.getByRole("button", { name: "Edit", exact: true }).click();
  await intent.getByLabel("Intent", { exact: true }).fill(EDITED);
  await intent.getByRole("button", { name: "Save intent" }).click();
  await expect(intent.locator(".intent-version")).toHaveText("v2");
  await expect(banner).toContainText("reviews version 2, the current intent. You applied one later intent to it.");
  expect((await probe()).run.intent?.rawGoal).toBe(EDITED);
  await settled(daemon, sessionId);

  // A follow-up the classifier reads as an amendment: a change nobody clicked. The run stays on v2.
  await tabs.nth(0).click();
  const reply = detail.getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled();
  await reply.fill(AMEND);
  await reply.press("Enter");
  await settled(daemon, sessionId);
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`)).objectiveVersion,
    { message: "the classifier's amendment should land as version 3" }).toBe(3);
  await tabs.nth(1).click();
  await expect(banner).toContainText("reviews version 2, behind version 3. It keeps reviewing version 2 until you apply the current intent to it.");
  await expect(runs.getByRole("button", { name: "Apply to this run" })).toBeVisible();
  expect((await probe()).run.intent?.intentSource?.objectiveVersion).toBe(2);
  await shoot(detail, "intent-tab-behind");

  // A second window keeps the session's Intent tab open while the Runs page applies the intent.
  const other = await dashboard.context().newPage();
  await other.setViewportSize({ width: 1600, height: 1100 });
  await other.goto(`${daemon.baseURL}/`);
  await other.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const otherDetail = other.locator(".console-detail");
  await otherDetail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").nth(1).click();
  const otherRuns = otherDetail.getByRole("region", { name: "Workflow runs" });
  await expect(otherRuns.getByRole("status")).toContainText("reviews version 2, behind version 3.");

  // The Runs page says the same, and its Apply to this run adopts version 3.
  await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
  await dashboard.getByRole("tab", { name: /^Intent/ }).click();
  const versions = dashboard.getByRole("region", { name: "Intent versions" });
  await expect(versions).toContainText("Reviews intent v2");
  await expect(versions.getByRole("status")).toHaveText("Behind: the intent is now v3");
  await expect(dashboard.getByText("Judged against intent v1", { exact: true })).toBeVisible();
  await shoot(dashboard, "runs-page-behind");
  await versions.getByRole("button", { name: "Apply to this run" }).click();
  await expect(versions).toContainText("Reviews intent v3");
  await expect(versions.getByRole("status")).toHaveCount(0);
  // The other window's Intent tab rereads on its own: no Behind state, no Apply to this run.
  await expect(otherRuns.getByRole("status")).toContainText("reviews version 3, the current intent. You applied 2 later intents to it.");
  await expect(otherRuns.getByRole("button", { name: "Apply to this run" })).toHaveCount(0);
  await other.close();
  await versions.getByText("Intent adoptions", { exact: true }).click();
  const listed = versions.locator(".wf-run-adoptions li");
  await expect(listed).toHaveCount(2);
  await expect(listed.nth(0)).toContainText("Intent v2 applied after round 1 by you, in the browser");
  await expect(listed.nth(1)).toContainText("Intent v3 applied after round 1 by you, in the browser");
  await shoot(dashboard, "runs-page-adoptions");

  // Round 2 is judged against v3, and the judge that passed in round 1 runs again.
  await api(daemon, `/api/workflow-runs/${run.id}/set-persona-directive`, {
    requestId: "fix-second", nodeId: "second", feedback: "E2E_DIRECTIVE_PASS_VERDICT",
  });
  await api(daemon, `/api/workflow-runs/${run.id}/resubmit`, { requestId: "round-2", resubmitUnchanged: true });
  await expect.poll(async () => (await probe()).run.status, { timeout: 40_000 }).toBe("completed");
  const after = await probe();
  const repair = after.submissions.find((submission) => submission.round === 2)!;
  const judges = after.attempts.filter((attempt) => attempt.submissionId === repair.id && attempt.persona);
  expect(judges.find((attempt) => attempt.nodeId === "first")?.runner).toBe("claude");
  expect(judges.find((attempt) => attempt.nodeId === "second")?.runner).toBe("claude");
  await dashboard.reload();
  const pipeline = dashboard.locator(".wf-pipeline-strip");
  const row = pipeline.locator("li.wf-pipeline-reviewer").filter({ hasText: "First judge" });
  await expect(row).toContainText("Passed");
  await expect(row).not.toContainText("Not re-run");
  await dashboard.getByRole("tab", { name: /^Intent/ }).click();
  await expect(dashboard.getByText("Judged against intent v3", { exact: true })).toBeVisible();
  await shoot(dashboard, "runs-page-round-2");
});
