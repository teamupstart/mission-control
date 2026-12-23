import { withDaemonDb } from "./daemon-db.ts";
import { expect, type Page } from "@playwright/test";
import type { LlmRunnerId } from "../../src/shared/llm.ts";
import type { DaemonHandle } from "./daemon.ts";

/**
 * A workflow run that has spent every repair round it was allowed and sits `blocked`, with its
 * session and task, driven through the dashboard and the daemon's own routes as an operator would.
 * No model is called: the reviewer is the suite's scripted persona (`E2E_FAIL_VERDICT`) and the
 * agent is the fake one.
 *
 * Shared by specs that need a run to grant rounds to. `workflow-round-limit-grant.spec.ts` keeps
 * its own copy of this flow, so it reads as one story from top to bottom.
 */

export async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

/** Dispatches a held session through the dashboard, with no workflow of its own. */
async function dispatch(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("hold a session for the workflow fixes spec");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

const statusOf = async (daemon: DaemonHandle, runId: string): Promise<string> =>
  (await api<{ run: { status: string } }>(daemon, `/api/workflow-runs/${runId}`)).run.status;

export interface RoundLimitedRun {
  runId: string;
  sessionId: string;
  /** The binding the run belongs to, for a spec that rebinds the task. */
  bindingId: string;
}

/** A preview review waiting for the operator to resubmit after the first round. */
export async function seedOwedRun(page: Page, daemon: DaemonHandle, reviewerRunner?: LlmRunnerId, includeCommand = false, optionalCommand = false, extraCheck?: "lint"): Promise<RoundLimitedRun> {
  await dispatch(page, daemon);
  let sessionId = "";
  await expect
    .poll(async () => {
      const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
      const live = sessions.find((session) => session.state !== "exited");
      sessionId = live?.id ?? "";
      return live?.state ?? "";
    }, { message: "the dispatched session should settle to idle" })
    .toBe("idle");

  const reviewer = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Never satisfied", guidanceMarkdown: "# Never satisfied\n\nE2E_FAIL_VERDICT", runner: reviewerRunner,
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "E2E workflow fixes",
    draft: {
      nodes: [
        { id: "session-node", kind: "session", position: { x: 0, y: 0 } },
        ...(includeCommand ? [{ id: "build", kind: "check", slot: "build", position: { x: 110, y: 0 }, ...(optionalCommand ? { optionalForRecovery: true } : {}) }] : []),
        ...(extraCheck ? [{ id: extraCheck, kind: "check", slot: extraCheck, position: { x: 165, y: 0 } }] : []),
        { id: "reviewer", kind: "persona", personaId: reviewer.id, position: { x: 220, y: 0 } },
        { id: "end-node", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "e-submit", source: "session-node", sourcePort: "submitted", target: includeCommand ? "build" : "reviewer", targetPort: "activate" },
        ...(includeCommand ? [
          { id: "build-pass", source: "build", sourcePort: "pass", target: extraCheck ?? "reviewer", targetPort: "activate" },
          { id: "build-fail", source: "build", sourcePort: "fail", target: "session-node", targetPort: "return_for_changes" },
        ] : []),
        ...(extraCheck ? [
          { id: "extra-pass", source: extraCheck, sourcePort: "pass", target: "reviewer", targetPort: "activate" },
          { id: "extra-fail", source: extraCheck, sourcePort: "fail", target: "session-node", targetPort: "return_for_changes" },
        ] : []),
        { id: "e-pass", source: "reviewer", sourcePort: "pass", target: "end-node", targetPort: "terminal" },
        { id: "e-fail", source: "reviewer", sourcePort: "fail", target: "session-node", targetPort: "return_for_changes" },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(daemon, `/api/workflows/${workflow.workflow.id}/publish`, { expectedDraftRevision: 1 });
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id,
    sessionId,
    deliveryMode: "preview",
    maxRepairRounds: 1,
  });
  const submitted = await api<{ run: { id: string } }>(daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "e2e-fixes-submit" });
  const runId = submitted.run.id;
  await expect.poll(() => statusOf(daemon, runId), { timeout: 40_000 }).toBe("waiting_for_session");
  return { runId, sessionId, bindingId: binding.id };
}

/** Seeds a run blocked at its repair limit (`maxRepairRounds` 1, both rounds spent). */
export async function seedRoundLimitedRun(page: Page, daemon: DaemonHandle, reviewerRunner?: LlmRunnerId): Promise<RoundLimitedRun> {
  const seeded = await seedOwedRun(page, daemon, reviewerRunner);
  const { runId } = seeded;
  await api(daemon, `/api/workflow-runs/${runId}/resubmit`, { requestId: "e2e-fixes-2", resubmitUnchanged: true });
  await expect.poll(() => statusOf(daemon, runId), { timeout: 40_000 }).toBe("waiting_for_session");
  // The refusal that blocks the run: round 3 is past the budget.
  const refused = await fetch(`${daemon.baseURL}/api/workflow-runs/${runId}/resubmit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "e2e-fixes-3", resubmitUnchanged: true }),
  });
  expect(refused.status).toBe(409);
  await expect.poll(async () => statusOf(daemon, runId), { message: "the refusal should block the run" }).toBe("blocked");
  return seeded;
}

/** Seed the same typed timeout the command executor persists, on a real captured checkout. */
export async function seedScopedCommandStop(page: Page, daemon: DaemonHandle,
  { requireGrant = false, previousExclusion = false } = {},
) {
  for (const id of ["workflow-inbox-cards", "workflow-inbox-stage-ledger", "headless-mode"]) {
    await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled: true }, "PUT");
  }
  const seeded = await seedOwedRun(page, daemon, undefined, true, true, previousExclusion ? "lint" : undefined);
  const { runId } = seeded;
  withDaemonDb(daemon, db => {
    const submission = db.prepare("SELECT id FROM workflow_submissions WHERE run_id = ?").get(runId)!;
    const attempt = db.prepare("SELECT id FROM workflow_node_attempts WHERE submission_id = ? AND node_id = 'build'").get(submission.id)!;
    db.prepare("DELETE FROM workflow_node_attempts WHERE submission_id = ? AND node_id = 'reviewer'").run(submission.id);
    db.prepare("UPDATE workflow_submissions SET status = 'failed', round = ? WHERE id = ?")
      .run(requireGrant ? 2 : 1, submission.id);
    db.prepare(`UPDATE workflow_node_attempts SET state = 'error', verdict_json = NULL, error = 'Command timed out',
      failure_kind = 'command_timeout', output_json = ? WHERE id = ?`).run(JSON.stringify({ commandTimeoutMs: 600000 }), attempt.id);
    db.prepare(`UPDATE workflow_runs SET status = 'blocked', current_phase = 'infrastructure_error',
      gate_state_json = ? WHERE id = ?`).run(JSON.stringify({
      nodeId: "build", failedAttemptId: attempt.id, attempts: 1, error: "Command timed out",
    }), runId);
  });
  await api(daemon, `/api/workflow-runs/${runId}/set-persona-directive`, {
    nodeId: "reviewer", requestId: "scoped-exception-reviewer", feedback: "E2E_DIRECTIVE_PASS_VERDICT",
  });
  if (previousExclusion) await api(daemon, `/api/workflow-runs/${runId}/set-nodes-disabled`, {
    nodeIds: ["lint"], disabled: true, requestId: "existing-lint-exclusion",
  });
  return seeded;
}
