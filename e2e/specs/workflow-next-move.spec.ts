import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { mkdirSync } from "node:fs";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { routeSwitchable } from "../fixtures/switchable-route.ts";

/**
 * The one derived next move, driven the way an operator drives it.
 *
 * The run header used to offer every control a run might accept, side by side and all the same
 * weight - including `Submit unchanged`, which only ever answers a `workflow_unchanged_evidence`
 * refusal and was rendered as a co-equal twin before any refusal had happened. `runNextMove`
 * replaces the row with one primary, and this spec walks the sequence that proves it is derived
 * rather than assembled: a waiting run offers the fresh resubmission alone, the daemon refuses it
 * because the snapshot has not moved, and the SAME single primary becomes the recovery for that
 * exact refusal.
 *
 * The second half is also the only place the cost of that refusal is observable. The daemon now
 * asks the repository whether the work has moved BEFORE it captures anything, so a refusal opens
 * no round and writes no submission - and the recovery that follows it opens exactly one. Both a
 * refusal that quietly burned a round and a recovery that burned a second look identical in the
 * browser, so the round number is read off the daemon at the end. It is the only witness.
 *
 * No other layer reaches this. The unit table decides the move from a detail handed to it; only a
 * browser against a live daemon proves the refusal round-trips and the primary repaints into its
 * successor.
 */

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

interface RunProbe {
  summary: { round: number };
  run: { status: string; currentPhase: string };
}

const probe = (daemon: DaemonHandle, runId: string): Promise<RunProbe> =>
  api<RunProbe>(daemon, `/api/workflow-runs/${runId}`);

/** Dispatch one agent from the modal - the sanctioned way to get a live, bindable session. */
async function dispatch(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("hold a session for the next-move spec");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

/** A run parked in `waiting_for_session` on a scripted failing verdict. */
async function seedFailedRun(page: Page, daemon: DaemonHandle): Promise<string> {
  await dispatch(page, daemon);
  // Wait for IDLE, not merely alive: evidence capture aborts with `conversation_changed` if the
  // transcript moves under it, and the dispatch's seeded first turn is still being answered by
  // the fake agent right after the card appears. It matters twice over here, because the
  // transcript's size is part of the evidence fingerprint this spec needs to stay still.
  let sessionId = "";
  await expect
    .poll(async () => {
      const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
      const live = sessions.find((session) => session.state !== "exited");
      sessionId = live?.id ?? "";
      return live?.state ?? "";
    }, { message: "the dispatched session should settle to idle before evidence capture" })
    .toBe("idle");

  const reviewer = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Blocking reviewer",
    guidanceMarkdown: "# Blocking reviewer\n\nE2E_FAIL_VERDICT",
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "E2E next move",
    draft: {
      nodes: [
        { id: "session-node", kind: "session", position: { x: 0, y: 0 } },
        { id: "reviewer", kind: "persona", personaId: reviewer.id, position: { x: 220, y: 0 } },
        { id: "end-node", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "e-submit", source: "session-node", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
        { id: "e-pass", source: "reviewer", sourcePort: "pass", target: "end-node", targetPort: "terminal" },
        { id: "e-fail", source: "reviewer", sourcePort: "fail", target: "session-node", targetPort: "return_for_changes" },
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
    // Preview, so no repair packet is delivered to the session. That is what keeps the evidence
    // snapshot still between rounds, which is what makes the refusal below deterministic.
    deliveryMode: "preview",
  });
  const submitted = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: "e2e-next-move-submit-1" },
  );
  const runId = submitted.run.id;

  try {
    await expect
      .poll(async () => (await probe(daemon, runId)).run.status, {
        message: "round 1 should park in waiting_for_session on the scripted fail verdict",
        timeout: 40_000,
      })
      .toBe("waiting_for_session");
  } catch (caught) {
    console.log(`DAEMON LOG TAIL:\n${daemon.readLog().split("\n").slice(-60).join("\n")}`);
    throw caught;
  }
  return runId;
}

test("recovery controls follow daemon capabilities and fail closed for an unknown phase", async ({ dashboard, daemon }) => {
  const runId = await seedFailedRun(dashboard, daemon);
  const url = `${daemon.baseURL}/api/workflow-runs/${runId}`;
  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  await expect(header.getByRole("button", { name: "Preview fresh evidence" })).toBeVisible();
  await expect(header.getByRole("button", { name: "Cancel run" })).toBeVisible();

  // One route for the run's detail, switched between answers rather than unrouted: a stream event
  // can read the detail again while the reload's read is still open, and unrouting with two reads
  // in flight hands the second to the network mid-handler (see `fixtures/switchable-route.ts`).
  const detail = await routeSwitchable(dashboard, url);

  // Simulate a newer daemon withdrawing permissions without changing its explanatory phase.
  await detail.use(async (route) => {
    const response = await route.fetch();
    const data = await response.json() as WorkflowRunDetail;
    data.summary.recovery = { ...data.summary.recovery!, operations: [], primary: null, triage: null };
    data.run.recovery = data.summary.recovery;
    await route.fulfill({ response, json: data });
  });
  await dashboard.reload();
  await expect(header.getByRole("heading", { name: "E2E next move" })).toBeVisible();
  await expect(header.locator("button.btn-primary")).toHaveCount(0);
  await expect(header.getByRole("button", { name: "Cancel run" })).toHaveCount(0);

  // A new explanatory phase must not withdraw an operation explicitly offered by that daemon.
  await detail.use(async (route) => {
    const response = await route.fetch();
    const data = await response.json() as WorkflowRunDetail;
    data.run.currentPhase = data.summary.phase = "a_new_daemon_phase";
    await route.fulfill({ response, json: data });
  });
  await dashboard.reload();
  await expect(header.getByRole("button", { name: "Preview fresh evidence" })).toBeVisible();
  // Back to the daemon's own answer. Every read already being rewritten finishes before the
  // database write and reload below.
  await detail.use(null);

  // Now the stored phase itself is unknown to the daemon. Its projection permits cancellation only.
  withDaemonDb(daemon, (db) => db.prepare(
    "UPDATE workflow_runs SET status = 'blocked', current_phase = 'a_new_daemon_phase' WHERE id = ?",
  ).run(runId));
  await dashboard.reload();
  await expect(header.getByText("This daemon does not recognize the run's phase.")).toBeVisible();
  await expect(header.locator("button.btn-primary")).toHaveCount(0);
  await expect(header.getByRole("button", { name: "Cancel run" })).toBeVisible();
  const read = await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
  expect(read.summary.recovery?.operations).toEqual(["cancel"]);
  expect(read.run.recovery).toEqual(read.summary.recovery);
  const refused = await fetch(`${url}/resubmit`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId: "unknown-phase-resubmit" }),
  });
  expect(refused.status).toBe(409);
  if (process.env.MC_E2E_EVIDENCE) {
    const destination = artifactsDir("workflow-recovery-capabilities");
    mkdirSync(destination, { recursive: true });
    await header.screenshot({ path: `${destination}unknown-phase.png` });
    console.log("CAPTURED e2e/.artifacts/workflow-recovery-capabilities/unknown-phase.png");
  }
});

test("the header offers one derived move, and it becomes the recovery for its own refusal", async ({
  dashboard,
  daemon,
}) => {
  const runId = await seedFailedRun(dashboard, daemon);
  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);

  const header = dashboard.locator("header.wf-run-head");
  const primary = header.locator("button.btn-primary");

  // One primary, and only one. The row this replaced put five controls of equal weight here.
  await expect(primary).toHaveCount(1);
  await expect(primary).toHaveText("Preview fresh evidence");
  await expect(header.getByRole("button", { name: "Preview unchanged" })).toHaveCount(0);
  // A run with a move needs no paragraph explaining itself.
  await expect(header.locator("p.wf-run-why")).toHaveCount(0);

  expect((await probe(daemon, runId)).summary.round).toBe(1);

  /*
   * Clicking it advances the run, and the advance the daemon actually makes is a refusal: two
   * git reads say the repository is byte-identical to the one round 1 already reviewed, because
   * nothing was ever delivered to the session. That parks the run in `unchanged_repository` - a
   * phase, persisted, which is why the affordance below survives a reload rather than living in
   * component state.
  */
  await primary.click();
  await dashboard.getByRole("dialog", { name: "Preview fresh evidence" })
    .getByRole("button", { name: "Preview fresh evidence" })
    .click();
  await expect
    .poll(async () => (await probe(daemon, runId)).run.currentPhase, {
      message: "the fresh resubmission should be refused for an unmoved repository",
      timeout: 40_000,
    })
    .toBe("unchanged_repository");

  const refused = await probe(daemon, runId);
  expect(refused.run.status).toBe("waiting_for_session");
  /*
   * And the refusal cost NOTHING. It is asked before the capture precisely so that it can be
   * free: round 1 is still the run's last round, and the recovery below is what opens round 2.
   * The older refusal ran after the capture, so declining the work still spent the round - which
   * is what made the header's own recovery read as a second charge for the same answer.
   */
  expect(refused.summary.round).toBe(1);

  // The SAME single primary is now the recovery, in the operator's language rather than the
  // route's. Still one control, not two.
  await expect(primary).toHaveText("Preview unchanged", { timeout: 40_000 });
  await expect(primary).toHaveCount(1);
  await expect(header.getByRole("button", { name: "Preview fresh evidence" })).toHaveCount(0);

  /*
   * RELOAD before taking it, which is the whole point of this step.
   *
   * The request id this recovery has to replay used to live in a `useRef`, so a reload emptied it
   * and the button went on promising the existing snapshot while the daemon opened a fresh repair
   * round instead. Nothing on screen changed - the label, the confirm and the outcome were all
   * identical - so the only way to catch it is to reload here and check the round at the end.
   *
   * The affordance itself has to survive too: the daemon persists the refusal as a run phase, so
   * a remounted header derives the same move from detail alone.
   */
  await dashboard.reload();
  await expect(primary).toHaveText("Preview unchanged", { timeout: 40_000 });
  await expect(primary).toHaveCount(1);

  // It confirms first, because running every reviewer again against an unmoved snapshot spends
  // model tokens on evidence the operator has been told has not changed.
  await primary.click();
  const confirm = dashboard.getByRole("dialog");
  // The sentence names what the daemon actually compared - the commit and the working tree -
  // rather than an evidence snapshot the refusal never got as far as taking.
  await expect(confirm).toContainText("has not changed since round 1");
  await expect(confirm).toContainText("spends one repair round");
  await confirm.getByRole("button", { name: "Preview unchanged" }).click();

  /*
   * The reviewer runs again and fails again, so the run comes back to the session.
   *
   * Waited for as status AND phase together, because the revived submission passes through
   * `running` on its way - and `running` is not `unchanged_evidence`, so a poll on the phase
   * alone settles mid-review and reads a round that has not finished moving.
   */
  await expect
    .poll(async () => {
      const state = await probe(daemon, runId);
      return `${state.run.status}/${state.run.currentPhase}`;
    }, {
      message: "confirming the unchanged work should re-run the review and park it again",
      timeout: 60_000,
    })
    .toMatch(/^waiting_for_session\/(?!unchanged_)/);

  /*
   * The witness for what the pair of clicks cost, and it is the only one.
   *
   * Round 2, not round 3 - across the reload above. The refusal opened no round, and the
   * override opened exactly one. A daemon that charged for the refusal as well would leave the
   * run on round 3 here while the label, the confirm and the re-review all looked exactly the
   * same in the browser.
   */
  const after = await probe(daemon, runId);
  expect(after.summary.round).toBe(2);
  expect(after.run.status).toBe("waiting_for_session");
  await expect(dashboard.locator(".wf-run-scrubber")).toContainText("Round 2");
});

test("a run blocked on check cleanup restarts from the header with an unchanged repository", async ({
  dashboard,
  daemon,
}) => {
  const runId = await seedFailedRun(dashboard, daemon);
  /*
   * The block a killed worktree hand-back leaves: the check passed, its result was withheld, and
   * nothing about the repository needs to change. Written behind the daemon because producing it
   * for real needs a `git worktree remove` killed by its timeout on a loaded machine.
   */
  withDaemonDb(daemon, (db) => db.prepare(
    `UPDATE workflow_runs SET status = 'blocked', current_phase = 'check_cleanup_unresolved',
            gate_state_json = ? WHERE id = ?`,
  ).run(JSON.stringify({
    nodeId: "reviewer",
    attempts: 1,
    error: "the worktree could not be handed back (timed out after 30 s), and the lease is kept",
  }), runId));
  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);

  const header = dashboard.locator("header.wf-run-head");
  // Reclamation clears this block on its own, so the page says no action is needed and offers
  // the resubmission as an override. That override is the operator's route the issue reported.
  await expect(header.getByText("Mission Control retries worktree cleanup automatically.")).toBeVisible();
  const resubmit = header.getByRole("button", { name: /^Preview fresh evidence/ });
  await expect(resubmit).toHaveCount(1);

  await resubmit.click();
  const confirm = dashboard.getByRole("dialog", { name: "Preview fresh evidence" });
  await expect(confirm).toContainText(
    "The checks withheld for worktree cleanup run again even if the repository has not moved.",
  );
  await expect(confirm).not.toContainText("it will say so instead of spending one");
  await confirm.getByRole("button", { name: "Preview fresh evidence" }).click();

  // The repository is byte-identical to round 1, and the resubmission still opens round 2
  // instead of parking the run in `unchanged_repository`.
  await expect
    .poll(async () => (await probe(daemon, runId)).summary.round, {
      message: "the resubmission of a cleanup-blocked run should open round 2",
      timeout: 40_000,
    })
    .toBe(2);
  // Past evidence capture too: round 2 reviews the unchanged repository and comes back to the
  // session on the scripted verdict, never parking at either unchanged guard.
  await expect
    .poll(async () => {
      const state = await probe(daemon, runId);
      return `${state.run.status}/${state.run.currentPhase}`;
    }, {
      message: "round 2 should finish its review instead of parking as unchanged",
      timeout: 60_000,
    })
    .toBe("waiting_for_session/persona_feedback");
  expect((await probe(daemon, runId)).summary.round).toBe(2);
  await expect(dashboard.locator(".wf-run-scrubber")).toContainText("Round 2", { timeout: 40_000 });
  if (process.env.MC_E2E_EVIDENCE) {
    const destination = artifactsDir("workflow-check-cleanup-resubmit");
    mkdirSync(destination, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await header.screenshot({ path: `${destination}round-2.png` });
    console.log("CAPTURED e2e/.artifacts/workflow-check-cleanup-resubmit/round-2.png");
  }
});

test("a cleanup request's unlock command reads as a line of its own, with nothing after it", async ({ dashboard, daemon }) => {
  const runId = await seedFailedRun(dashboard, daemon);
  const command = "git -C '/state/repo' worktree unlock '/state/check-worktrees/attempt-1'";
  const attention = "Its Git worktree registration /state/repo/.git/worktrees/attempt-1 is locked, so it was left"
    + " in place. The next reclamation pass settles the lease once it is unlocked with this command:\n"
    + command;
  withDaemonDb(daemon, (db) => db.prepare(
    `UPDATE workflow_runs SET status = 'blocked', current_phase = 'check_cleanup_unresolved',
            gate_state_json = ? WHERE id = ?`,
  ).run(JSON.stringify({
    nodeId: "reviewer",
    attempts: 1,
    error: "the worktree could not be handed back, and the lease is kept: the registration is locked",
    attention,
  }), runId));
  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);

  const request = dashboard.getByRole("main").getByText("Worktree cleanup needs you.", { exact: false });
  await expect(request).toBeVisible();
  // What a person selects and copies: the rendered last line, exactly the command.
  const lines = (await request.innerText()).split("\n");
  expect(lines.at(-1)?.trim()).toBe(command);
});

test("a check cleanup that needs a person says so and names what to do", async ({ dashboard, daemon }) => {
  const runId = await seedFailedRun(dashboard, daemon);
  const leftover = "/state/check-worktrees/attempt-1";
  const attention = `${leftover} was leased before Mission Control recorded check tree identities, and it holds`
    + " files Git checked out for this attempt, but the directory itself cannot be proven to be this check's"
    + ` tree. It was left intact. If it is the check's leftover, delete ${leftover}; otherwise move it out of`
    + ` ${leftover}. The next reclamation pass then settles the lease.`;
  // Written behind the daemon, as the reclamation pass writes it once it refuses to delete a
  // directory it cannot prove is the check's.
  withDaemonDb(daemon, (db) => db.prepare(
    `UPDATE workflow_runs SET status = 'blocked', current_phase = 'check_cleanup_unresolved',
            gate_state_json = ? WHERE id = ?`,
  ).run(JSON.stringify({
    nodeId: "reviewer",
    attempts: 1,
    error: "the worktree could not be handed back (timed out after 30 s), and the lease is kept",
    attention,
  }), runId));
  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);

  const main = dashboard.getByRole("main");
  await expect(main.getByText(`Worktree cleanup needs you.`, { exact: false })).toContainText(attention);
  await expect(main).toContainText(`delete ${leftover}; otherwise move it out of ${leftover}`);
  // It no longer claims the block clears itself.
  await expect(main.getByText("Mission Control retries worktree cleanup automatically.")).toHaveCount(0);
  if (process.env.MC_E2E_EVIDENCE) {
    const destination = artifactsDir("workflow-check-cleanup-attention");
    mkdirSync(destination, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await dashboard.locator("header.wf-run-head").screenshot({ path: `${destination}needs-you.png` });
    console.log("CAPTURED e2e/.artifacts/workflow-check-cleanup-attention/needs-you.png");
  }
});
