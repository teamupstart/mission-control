import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

/**
 * Why a parked run is not moving, on the run itself.
 *
 * When the resumption sweep failed to resume a `waiting_for_session` run, the only trace was a
 * daemon log line naming the error's class - `error=Error` for every generic failure - and the
 * next tick wrote it again. The daemon now appends a `resumption_failed` run event carrying the
 * classified code and the bounded message when the reason changes: freely for the first eight
 * failures in a row, then once a new reason repeats (through the 32nd failure in a row) and
 * otherwise only at a power of two (see docs/workflows.md; `test/workflow-resumption.test.ts`
 * pins that write, its deduplication, the cap and the log summary).
 *
 * This spec pins what the operator reads: the event, in the shape the daemon writes it, reaches
 * the run's Timeline under the round it failed in, with the reason as text. The failure itself
 * is seeded, because the built daemon has no seam that makes a resumption throw on purpose, and
 * adding one to production code for a test would be a fault injector shipped to operators.
 * Everything downstream of the row - the detail route, the round grouping and the timeline
 * line - is real.
 *
 * No model tokens: the Persona's guidance carries `E2E_FAIL_VERDICT`, which the fake `claude`
 * binary answers with a fixed schema-valid refusal, so the run parks in `waiting_for_session`.
 */

const EVIDENCE = artifactsDir("workflow-resumption-failure");

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.locator(".wf-run-timeline").screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-resumption-failure/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

/** Dispatch one agent from the modal - the sanctioned way to get a live, bindable session. */
async function dispatch(page: Page, daemon: DaemonHandle): Promise<string> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?")
    .fill("hold a session for the resumption failure spec");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const live = sessions.find((session) => session.state !== "exited");
    sessionId = live?.id ?? "";
    return live?.state ?? "";
  }).toBe("idle");
  return sessionId;
}

/** One single-reviewer run that the reviewer refuses, so it parks waiting on the session. */
async function seedParkedRun(page: Page, daemon: DaemonHandle): Promise<string> {
  const sessionId = await dispatch(page, daemon);
  const persona = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Parking reviewer",
    guidanceMarkdown: "# Parking reviewer\n\nE2E_FAIL_VERDICT",
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "E2E resumption failure",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "reviewer", kind: "persona", personaId: persona.id, position: { x: 220, y: 0 } },
        { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "submit", source: "session", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
        { id: "pass", source: "reviewer", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "fail", source: "reviewer", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(
    daemon,
    `/api/workflows/${workflow.workflow.id}/publish`,
    { expectedDraftRevision: 1 },
  );
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id,
    sessionId,
    deliveryMode: "preview",
  });
  const submitted = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: "e2e-resumption-failure" },
  );
  try {
    await expect.poll(async () =>
      (await api<{ run: { status: string } }>(daemon, `/api/workflow-runs/${submitted.run.id}`)).run.status,
    { message: "round 1 should park in waiting_for_session", timeout: 40_000 }).toBe("waiting_for_session");
  } catch (caught) {
    console.log(`DAEMON LOG TAIL:\n${daemon.readLog().split("\n").slice(-60).join("\n")}`);
    throw caught;
  }
  return submitted.run.id;
}

const REASON = "Repository probe failed: fatal: not a git repository (or any of the parent directories)";

test("a parked run's failed resumption reads as a reason in its timeline", async ({ dashboard, daemon }) => {
  const runId = await seedParkedRun(dashboard, daemon);
  withDaemonDb(daemon, (db) => {
    const submission = db.prepare(
      "SELECT id, round FROM workflow_submissions WHERE run_id = ? ORDER BY round DESC LIMIT 1",
    ).get(runId) as { id: string; round: number };
    db.prepare(
      `INSERT INTO workflow_events (event_id, run_id, ts, event_kind, payload_json)
       VALUES (NULL, ?, ?, 'resumption_failed', ?)`,
    ).run(runId, Date.now(), JSON.stringify({
      submissionId: submission.id,
      round: submission.round,
      code: "Error",
      error: REASON,
    }));
  });

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const timeline = dashboard.locator(".wf-run-timeline");
  const round = timeline.locator(".wf-run-timeline-round").filter({ hasText: "Round 1" });
  const line = round.getByRole("listitem").filter({ hasText: "Resumption failed" });
  await expect(line).toHaveCount(1);
  // The reason itself, not the class name that used to be the whole record.
  await expect(line).toContainText(`error ${REASON}`);
  await expect(line).toContainText("code Error");
  // Filed under the round it failed in, so the line does not repeat the round it sits under.
  await expect(line).not.toContainText("round 1");
  await line.scrollIntoViewIfNeeded();
  await shoot(dashboard, "01-timeline");
});

test("a run blocked after repeated resumption failures says so and offers the next round", async ({
  dashboard,
  daemon,
}) => {
  const runId = await seedParkedRun(dashboard, daemon);
  // The state `blockFailedResumption` writes after eight identical failures: the blocked phase
  // carrying the reason, the failure the first sweep recorded, and the block itself.
  withDaemonDb(daemon, (db) => {
    const submission = db.prepare(
      "SELECT id, round FROM workflow_submissions WHERE run_id = ? ORDER BY round DESC LIMIT 1",
    ).get(runId) as { id: string; round: number };
    const reason = { submissionId: submission.id, round: submission.round, attempts: 8, code: "Error", error: REASON };
    const event = db.prepare(
      `INSERT INTO workflow_events (event_id, run_id, ts, event_kind, payload_json) VALUES (NULL, ?, ?, ?, ?)`,
    );
    event.run(runId, Date.now() - 120_000, "resumption_failed", JSON.stringify({
      submissionId: submission.id, round: submission.round, code: "Error", error: REASON,
    }));
    db.prepare(
      "UPDATE workflow_runs SET status = 'blocked', current_phase = 'resumption_failed', gate_state_json = ? WHERE id = ?",
    ).run(JSON.stringify(reason), runId);
    event.run(runId, Date.now(), "resumption_blocked", JSON.stringify({ ...reason, parkedPhase: "persona_feedback" }));
  });

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  // The runs rail names why it stopped, not just that it did.
  await expect(dashboard.getByText("automatic resumption failed", { exact: true })).toBeVisible();
  // The Timeline carries the block and the reason it gave up on.
  const round = dashboard.locator(".wf-run-timeline .wf-run-timeline-round").filter({ hasText: "Round 1" });
  const block = round.getByRole("listitem").filter({ hasText: "Resumption blocked" });
  await expect(block).toContainText("attempts 8");
  await expect(block).toContainText(`error ${REASON}`);
  // And the run is not a dead end: the next round is the operator's to start.
  await expect(dashboard.locator("header.wf-run-head").getByRole("button", { name: "Preview fresh evidence" }))
    .toBeEnabled();
  await dashboard.mouse.move(0, 0);
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    await dashboard.screenshot({ path: `${EVIDENCE}02-blocked.png`, fullPage: true });
    console.log("CAPTURED e2e/.artifacts/workflow-resumption-failure/02-blocked.png");
  }
});
