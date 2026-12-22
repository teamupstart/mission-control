import { mkdirSync, readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { shipRecoveryMarker } from "../../src/shared/ship-recovery.ts";

// The unstarted-workflow safety net, phase 2 (docs/plans/foreman-unstarted-workflow-safety-net).
//
// A session bound to a Foreman Complete workflow finishes its work, and Foreman's own pass does
// not start the workflow. With `foreman-workflow-auto-submit` on, the daemon's real stall detector
// draws one inbox Stuck row that names the workflow and the cause, the bind chip says the same,
// and one click starts the workflow through the real route.
//
// No Foreman worker runs in this suite. The artifact-only case seeds the one thing a worker would
// have written, the retired completion decision with `bindingPending`, into the daemon's database;
// everything downstream of it is real. The unresolved-intent case needs no seed: a ten-minute goal
// refresh window holds the follow-up unreconciled, exactly as an unclassified instruction does.
//
// Phase 3 adds the countdown. Foreman's one continuation is claimed through the daemon's real
// ship-recovery claim and delivery routes, which arm it; a heartbeat holds the Foreman lease so
// the row counts down rather than saying Foreman is not running; and Foreman's own start is the
// real claim route under Foreman's operation header. Only the worker process is stood in for: its
// due-time pass is pinned in test/prompted-wrapup-worker-e2e.test.ts.

const EVIDENCE = artifactsDir("workflow-unstarted-inbox");
const FLAG = "foreman-workflow-auto-submit";
const OBJECTIVE = "Ship the unstarted workflow notice";
const FOLLOW_UP = "make the heading bold as well";
const WORKFLOW = "E2E unstarted review";
const ARTIFACT_ONLY = `${WORKFLOW} v1 has not started: its diff holds only plan or review files, so Foreman did not claim it`;
const UNRESOLVED =
  `${WORKFLOW} v1 has not started: the latest instruction is unresolved, so Foreman cannot call the work complete`;

interface Goal {
  objective: string | null;
  objectiveVersion: number;
  promptRevision: number;
  resolvedPromptRevision: number;
}

interface SessionView {
  id: string;
  name: string;
  state: string;
  cwd: string | null;
  pendingTurns: unknown[];
  task?: { id: string; title: string; kind?: string } | null;
  workCycle?: { logicalKey: string; generation: number; active: boolean; completedAt: number | null } | null;
}

interface StallView {
  sessionId: string;
  kind: string;
  reason: string;
}

interface RunRow {
  id: string;
  status: string;
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

async function shoot(target: Page | Locator, page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-unstarted-inbox/${name}.png`);
}

async function session(daemon: DaemonHandle, id: string): Promise<SessionView> {
  return (await api<SessionView[]>(daemon, "/api/sessions")).find((s) => s.id === id)!;
}

/** Dispatch one agent with no workflow, and wait for its first work cycle to complete. */
async function dispatch(page: Page, daemon: DaemonHandle, kind: "ship" | "chat" = "ship"): Promise<SessionView> {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  if (kind === "chat") {
    await dialog.getByRole("combobox", { name: "Kind", exact: true }).selectOption("chat");
    await dialog.getByRole("textbox", { name: "What would you like to talk about?" }).fill(OBJECTIVE);
  } else {
    await dialog.getByPlaceholder("What should this agent do?").fill(OBJECTIVE);
    await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  }
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  if (kind === "chat") await completeChatTurn(daemon);

  let found: SessionView | undefined;
  await expect.poll(async () => {
    found = (await api<SessionView[]>(daemon, "/api/sessions")).find((s) => s.state !== "exited");
    const cycle = found?.workCycle;
    return found?.state === "idle" && Boolean(cycle && cycle.generation >= 1 && !cycle.active && cycle.completedAt);
  }, { message: "the dispatched session should finish its first work cycle", timeout: 60_000 }).toBe(true);
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${found!.id}/goal`)).resolvedPromptRevision,
    { message: "the opening instruction should become the objective" }).toBe(1);
  return found!;
}

/**
 * A chat runs on the Agent SDK, which captured the opener at launch. Only the completion hook is
 * supplied, as `chat-kind.spec.ts` does, so the turn has the work-cycle proof the net reads.
 */
async function completeChatTurn(daemon: DaemonHandle): Promise<void> {
  let live: (SessionView & { agent: string; agentSessionId: string | null }) | undefined;
  await expect.poll(async () => {
    live = (await api<Array<SessionView & { agent: string; agentSessionId: string | null }>>(daemon, "/api/sessions"))
      .find((s) => s.state !== "exited");
    return Boolean(live?.agentSessionId && live.state === "idle");
  }, { message: "the chat session should bind", timeout: 60_000 }).toBe(true);
  const token = readFileSync(`${daemon.home}/token`, "utf8").trim();
  const response = await fetch(`${daemon.baseURL}/hooks/Stop`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token },
    body: JSON.stringify({ agent: live!.agent, sessionId: live!.agentSessionId, cwd: live!.cwd, env: {} }),
  });
  expect(response.status).toBe(204);
}

/** A published one-reviewer workflow whose reviewer passes, bound with the Foreman complete trigger. */
async function bindWorkflow(daemon: DaemonHandle, sessionId: string): Promise<void> {
  const persona = await api<{ id: string }>(daemon, "/api/personas", {
    name: `${WORKFLOW} reviewer`,
    guidanceMarkdown: `# ${WORKFLOW} reviewer\n\nE2E_PASS_VERDICT`,
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: WORKFLOW,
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
  await api(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id,
    sessionId,
    triggerMode: "foreman_complete",
    deliveryMode: "preview",
  });
}

/** Wait for the daemon's real detector to report the unstarted workflow for this session. */
async function awaitUnstartedStall(daemon: DaemonHandle, sessionId: string, reason: string): Promise<void> {
  await expect.poll(async () => {
    const stalls = await api<StallView[]>(daemon, "/api/away/stalls");
    return stalls.find((s) => s.sessionId === sessionId && s.kind === "workflow-unstarted")?.reason ?? null;
  }, { message: "the detector should report the unstarted workflow", timeout: 180_000, intervals: [2_000] }).toBe(reason);
}

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const button = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await expectContentClearsBorder(inbox);
  return inbox;
}

/** Console layout, the one session's detail open; returns its bound chip. */
async function boundChip(page: Page, daemon: DaemonHandle): Promise<Locator> {
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
  await page.reload();
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = page.locator(".console-detail");
  await expect(detail.locator("header.detail-head")).toBeVisible();
  const chip = detail.locator("header.detail-head").getByRole("button", { name: `${WORKFLOW} v1`, exact: true });
  await expect(chip).toBeVisible();
  return chip;
}

async function runsFor(daemon: DaemonHandle, sessionId: string): Promise<RunRow[]> {
  return (await api<{ items: RunRow[] }>(daemon, `/api/workflow-runs?session=${encodeURIComponent(sessionId)}&limit=50`)).items;
}

async function prepare(daemon: DaemonHandle, foreman: Record<string, unknown> = {}): Promise<void> {
  await setFeatureFlag(daemon.baseURL, FLAG, true);
  await api(daemon, "/api/foreman/config", { enabled: true, mode: "live", repoAllowlist: [daemon.repo], ...foreman }, "PUT");
  await api(daemon, "/api/away", { detectStalls: true, stallUnfinishedMinutes: 1 }, "PUT");
}

/** What Foreman's prompted pass writes when the finished diff holds only review artifacts. */
async function seedArtifactOnlyRetire(daemon: DaemonHandle, sessionId: string): Promise<{ logicalKey: string; generation: number; episodeKey: string }> {
  const goal = await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`);
  const current = await session(daemon, sessionId);
  const cycle = current.workCycle!;
  const episodeKey = `intent:${goal.objectiveVersion}:${goal.promptRevision}`;
  withDaemonDb(daemon, (db) => {
    const changed = db.prepare(
      `INSERT INTO foreman_queues (note_key, cwd, prompted_consumed_generation, prompted_decision, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(note_key) DO UPDATE SET
           prompted_consumed_generation = excluded.prompted_consumed_generation,
           prompted_decision = excluded.prompted_decision,
           updated_at = excluded.updated_at`,
    ).run(cycle.logicalKey, current.cwd, cycle.generation, JSON.stringify({
      logicalKey: cycle.logicalKey,
      generation: cycle.generation,
      episodeKey,
      outcome: "retired",
      summary: "The completed diff contains only review artifacts.",
      gaps: [],
      bindingPending: true,
      decidedAt: Date.now(),
    }), Date.now());
    expect(changed.changes, "the session's queue row should take the retired decision").toBe(1);
  });
  return { logicalKey: cycle.logicalKey, generation: cycle.generation, episodeKey };
}

const FOREMAN_ACTOR = { "x-mission-operation-actor": "foreman" };

async function post(daemon: DaemonHandle, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${daemon.baseURL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/** Hold the Foreman lease the way a running worker does, so the row reads Foreman as running. */
function holdForemanLease(daemon: DaemonHandle): () => void {
  const beat = () => void post(daemon, "/api/foreman/heartbeat", { workerId: "e2e-unstarted" }).catch(() => undefined);
  beat();
  const timer = setInterval(beat, 15_000);
  return () => clearInterval(timer);
}

interface Expected {
  bindingId: string;
  workflowVersionId: string;
  episodeKey: string;
  generation: number;
}

/**
 * Claim and deliver Foreman's one continuation through the daemon's real ship-recovery routes,
 * once the session has been quiet for the one-minute recovery window. The claim arms the
 * countdown; the delivery re-stamps it. Returns what Foreman's start will expect.
 */
async function sendContinuation(daemon: DaemonHandle, sessionId: string, seeded: { logicalKey: string; generation: number; episodeKey: string }): Promise<Expected> {
  const taskId = (await session(daemon, sessionId)).task!.id;
  const identity = {
    taskId,
    logicalKey: seeded.logicalKey,
    generation: seeded.generation,
    episodeKey: seeded.episodeKey,
    decisionGeneration: seeded.generation,
    decisionOutcome: "retired",
    reason: "workflow_unstarted",
    attempt: 1,
    marker: shipRecoveryMarker({
      taskId, logicalKey: seeded.logicalKey, generation: seeded.generation, reason: "workflow_unstarted", attempt: 1,
    }),
  };
  let last = "";
  await expect.poll(async () => {
    const response = await post(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/queue/ship-recovery/claim`,
      { ...identity, payloadSummary: `This task's bound workflow, ${WORKFLOW} v1, has not started.`, deliveryRoute: "shepherd" },
      FOREMAN_ACTOR);
    last = `${response.status} ${await response.text()}`;
    return response.status;
  }, { message: "the continuation should be claimable once the quiet window passes", timeout: 150_000, intervals: [5_000] })
    .toBe(200);
  const delivered = await post(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/queue/ship-recovery/delivery`,
    { ...identity, delivery: "delivered" }, FOREMAN_ACTOR);
  expect(delivered.status, last).toBe(200);
  const view = (await api<{ items: Array<{ sessionId: string; result: (Expected & { armed: boolean; dueAt: number | null }) | null }> }>(
    daemon, "/api/workflow-unstarted")).items.find((item) => item.sessionId === sessionId);
  expect(view?.result, "the delivered continuation should arm the countdown").toMatchObject({ armed: true });
  const { bindingId, workflowVersionId, episodeKey, generation } = view!.result!;
  return { bindingId, workflowVersionId, episodeKey, generation };
}

function foremanStart(daemon: DaemonHandle, sessionId: string, expected: Expected): Promise<Response> {
  return post(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/workflow-unstarted/claim`, { expected }, FOREMAN_ACTOR);
}

function autoSubmitRecord(daemon: DaemonHandle, logicalKey: string): Record<string, unknown> | null {
  const row = withDaemonDb(daemon, (db) => db.prepare(
    "SELECT workflow_auto_submit AS r FROM foreman_queues WHERE note_key = ?",
  ).get(logicalKey)) as { r: string | null } | undefined;
  return row?.r ? (JSON.parse(row.r) as Record<string, unknown>) : null;
}

test.describe("an artifact-only completion Foreman retired", () => {
  test("the Stuck row and the chip name the workflow and the cause, and Submit now starts it", async ({ dashboard: page, daemon }) => {
    test.setTimeout(300_000);
    await prepare(daemon);
    const live = await dispatch(page, daemon);
    await bindWorkflow(daemon, live.id);

    // What Foreman's prompted pass writes when the finished diff holds only review artifacts and a
    // Foreman Complete binding still waits on the claim.
    const goal = await api<Goal>(daemon, `/api/sessions/${live.id}/goal`);
    const current = await session(daemon, live.id);
    const cycle = current.workCycle!;
    withDaemonDb(daemon, (db) => {
      // The work cycle lives in its own table; the queue row exists only once something wrote
      // one, so the decision is upserted the way the consume statement writes it.
      const changed = db.prepare(
        `INSERT INTO foreman_queues (note_key, cwd, prompted_consumed_generation, prompted_decision, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(note_key) DO UPDATE SET
             prompted_consumed_generation = excluded.prompted_consumed_generation,
             prompted_decision = excluded.prompted_decision,
             updated_at = excluded.updated_at`,
      ).run(cycle.logicalKey, current.cwd, cycle.generation, JSON.stringify({
        logicalKey: cycle.logicalKey,
        generation: cycle.generation,
        episodeKey: `intent:${goal.objectiveVersion}:${goal.promptRevision}`,
        outcome: "retired",
        summary: "The completed diff contains only review artifacts.",
        gaps: [],
        bindingPending: true,
        decidedAt: Date.now(),
      }), Date.now());
      expect(changed.changes, "the session's queue row should take the retired decision").toBe(1);
    });

    await awaitUnstartedStall(daemon, live.id, ARTIFACT_ONLY);

    // The bind chip says the same thing the row will.
    const chip = await boundChip(page, daemon);
    await expect(chip).toHaveClass(/\bstalled\b/);
    await expect(chip).toHaveAccessibleDescription(`${ARTIFACT_ONLY}. Click for ways to proceed.`);
    await shoot(page.locator(".console-detail header.detail-head"), page, "01-chip-artifact-only");

    const inbox = await openInbox(page);
    const named = await session(daemon, live.id);
    const name = named.task?.title ?? named.name;
    const row = inbox.getByRole("region", { name: `${name} is stuck` });
    await expect(row).toContainText(ARTIFACT_ONLY, { timeout: 15_000 });
    await expect(row).toContainText("Workflow not started");
    await expect(row).toContainText(`Missing step: starting ${WORKFLOW} v1, which waits on this session's finished work.`);
    // No Foreman worker runs in this suite, so the row says nothing else will start it.
    await expect(row).toContainText("Foreman is not running; submit manually.");
    await expect(row.getByRole("button", { name: /Accept intent and start workflow/ })).toHaveCount(0);
    const submit = row.getByRole("button", { name: /^Submit now/ });
    await expect(submit).toBeEnabled();
    await shoot(row, page, "02-row-artifact-only");

    expect(await runsFor(daemon, live.id)).toEqual([]);
    // Submit now is the row's dialog default, so the keyboard presses it.
    await expect.soft(submit).toHaveAttribute("data-dialog-default", "keep-open");
    await submit.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect.poll(async () => (await runsFor(daemon, live.id)).length,
      { message: "Submit now should start one run" }).toBe(1);
    await expect(row).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(async () => (await api<StallView[]>(daemon, "/api/away/stalls"))
      .some((s) => s.sessionId === live.id && s.kind === "workflow-unstarted")).toBe(false);
    // The retired decision is kept: the operator's start is a second decision, not a rewrite.
    const decision = withDaemonDb(daemon, (db) => db.prepare(
      "SELECT prompted_decision AS d, workflow_auto_submit AS r FROM foreman_queues WHERE note_key = ?",
    ).get(cycle.logicalKey)) as { d: string; r: string };
    expect(JSON.parse(decision.d)).toMatchObject({ outcome: "retired", bindingPending: true });
    expect(JSON.parse(decision.r)).toMatchObject({ state: "submitted", cause: "artifact_only" });
  });
});

test.describe("a follow-up still reconciling", () => {
  test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "600000" } });

  test("Accept intent and start workflow accepts the objective and the run freezes it", async ({ dashboard: page, daemon }) => {
    test.setTimeout(300_000);
    // The intent card path is the editable-intent preview's; here the instruction just waits.
    await setFeatureFlag(daemon.baseURL, "editable-intent", false);
    await prepare(daemon);
    const live = await dispatch(page, daemon);
    await bindWorkflow(daemon, live.id);

    const sent = await fetch(`${daemon.baseURL}/api/sessions/${encodeURIComponent(live.id)}/inject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: FOLLOW_UP, origin: "human" }),
    });
    expect(sent.ok, await sent.clone().text()).toBe(true);
    await expect.poll(async () => {
      const current = await session(daemon, live.id);
      const goal = await api<Goal>(daemon, `/api/sessions/${live.id}/goal`);
      const cycle = current.workCycle;
      return current.state === "idle" && current.pendingTurns.length === 0
        && goal.resolvedPromptRevision < goal.promptRevision
        && Boolean(cycle && cycle.generation >= 2 && !cycle.active && cycle.completedAt !== null);
    }, { message: "the follow-up should finish its turn and stay unreconciled", timeout: 60_000 }).toBe(true);

    await awaitUnstartedStall(daemon, live.id, UNRESOLVED);

    const chip = await boundChip(page, daemon);
    await expect(chip).toHaveAccessibleDescription(`${UNRESOLVED}. Click for ways to proceed.`);

    const inbox = await openInbox(page);
    const current = await session(daemon, live.id);
    const name = current.task?.title ?? current.name;
    const row = inbox.getByRole("region", { name: `${name} is stuck` });
    await expect(row).toContainText(UNRESOLVED, { timeout: 15_000 });
    // The confirm line quotes the objective the run will freeze.
    await expect(row).toContainText(`Accepting freezes this objective for the run: ${OBJECTIVE}`);
    await expect(row.getByRole("button", { name: /^Submit now/ })).toHaveCount(0);
    const accept = row.getByRole("button", { name: /^Accept intent and start workflow/ });
    await expect(accept).toBeEnabled();
    await shoot(row, page, "03-row-unresolved-intent");

    // Accept and start is the row's dialog default, so the keyboard presses it.
    await expect.soft(accept).toHaveAttribute("data-dialog-default", "keep-open");
    await accept.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    let runId = "";
    await expect.poll(async () => {
      runId = (await runsFor(daemon, live.id))[0]?.id ?? "";
      return runId;
    }, { message: "Accept intent and start workflow should start one run" }).not.toBe("");
    await expect(row).toHaveCount(0, { timeout: 15_000 });
    const goal = await api<Goal>(daemon, `/api/sessions/${live.id}/goal`);
    expect(goal.resolvedPromptRevision).toBe(goal.promptRevision);
    expect(goal.objective).toBe(OBJECTIVE);

    // The run's Intent tab shows the objective that was accepted.
    await page.keyboard.press("Escape");
    await page.goto(`${daemon.baseURL}/#/runs/${encodeURIComponent(runId)}`);
    await page.getByRole("tab", { name: /^Intent/ }).click();
    const pane = page.getByRole("tabpanel", { name: /^Intent/ });
    await expect(pane).toContainText(OBJECTIVE);
    await expect(pane.getByRole("note")).toHaveCount(0);
    await shoot(pane, page, "04-run-intent-accepted");
  });
});

test.describe("the countdown after Foreman's one continuation", () => {
  test("a ship task counts down on the row and the chip, then Foreman starts its workflow once", async ({ dashboard: page, daemon }) => {
    test.setTimeout(420_000);
    await prepare(daemon, { shipRecoveryMinutes: 1 });
    const release = holdForemanLease(daemon);
    try {
      const live = await dispatch(page, daemon);
      await bindWorkflow(daemon, live.id);
      const seeded = await seedArtifactOnlyRetire(daemon, live.id);
      await awaitUnstartedStall(daemon, live.id, ARTIFACT_ONLY);

      const expected = await sendContinuation(daemon, live.id, seeded);
      expect(autoSubmitRecord(daemon, seeded.logicalKey)).toMatchObject({ state: "armed", cause: "artifact_only" });
      // Foreman's own start refuses until the countdown runs out.
      expect((await (await foremanStart(daemon, live.id, expected)).json()).code).toBe("not_due");

      const chip = await boundChip(page, daemon);
      await expect(chip).toHaveAccessibleDescription(
        new RegExp(`^${ARTIFACT_ONLY}\\. Starts automatically (in 1 min|any moment now)\\. Click for ways to proceed\\.$`));
      await shoot(page.locator(".console-detail header.detail-head"), page, "05-chip-countdown");

      const inbox = await openInbox(page);
      const named = await session(daemon, live.id);
      const row = inbox.getByRole("region", { name: `${named.task?.title ?? named.name} is stuck` });
      await expect(row).toContainText(ARTIFACT_ONLY, { timeout: 15_000 });
      await expect(row).toContainText(
        /Starts automatically (in 1 min|any moment now)\. Dismiss hides this row without stopping it; Hold stops it for this instruction\./);
      await expect(row).not.toContainText("Foreman is not running");
      await expect(row.getByRole("button", { name: /^Hold/ })).toBeEnabled();
      await expect(row.getByRole("button", { name: /^Submit now/ })).toBeEnabled();
      await shoot(row, page, "06-row-countdown");

      // At the due time Foreman's start lands through the real claim route, exactly once.
      let started: { runId?: string; idempotent?: boolean } = {};
      await expect.poll(async () => {
        const response = await foremanStart(daemon, live.id, expected);
        started = await response.json() as typeof started;
        return response.status;
      }, { message: "Foreman's start should land once the countdown runs out", timeout: 120_000, intervals: [5_000] }).toBe(202);
      expect(started.idempotent).toBe(false);
      const replay = await foremanStart(daemon, live.id, expected);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ runId: started.runId, idempotent: true });
      await expect.poll(async () => (await runsFor(daemon, live.id)).map((run) => run.id)).toEqual([started.runId]);
      await expect(row).toHaveCount(0, { timeout: 15_000 });
      expect(autoSubmitRecord(daemon, seeded.logicalKey)).toMatchObject({ state: "submitted", cause: "artifact_only" });
    } finally {
      release();
    }
  });

  test("a chip-bound chat counts down, and Hold stops the start but keeps Submit now", async ({ dashboard: page, daemon }) => {
    test.setTimeout(420_000);
    await prepare(daemon, { shipRecoveryMinutes: 1 });
    const release = holdForemanLease(daemon);
    try {
      const live = await dispatch(page, daemon, "chat");
      expect(live.task?.kind).toBe("chat");
      await bindWorkflow(daemon, live.id);
      const seeded = await seedArtifactOnlyRetire(daemon, live.id);
      await awaitUnstartedStall(daemon, live.id, ARTIFACT_ONLY);
      // A bound chat reaches the continuation through the widened gate.
      const expected = await sendContinuation(daemon, live.id, seeded);

      const inbox = await openInbox(page);
      const named = await session(daemon, live.id);
      const row = inbox.getByRole("region", { name: `${named.task?.title ?? named.name} is stuck` });
      await expect(row).toContainText(/Starts automatically (in 1 min|any moment now)\./, { timeout: 15_000 });
      await row.getByRole("button", { name: /^Hold/ }).click();
      // The button confirms at once. The Hold re-reads the daemon's stall rows in the same
      // request, and the row redraws on the dashboard's next five-second poll.
      await expect(row).toContainText("Held auto-submit for this instruction.");
      await expect.poll(async () => {
        const stall = (await api<Array<StallView & { facts?: { heldAt?: number | null; mode?: string } }>>(daemon, "/api/away/stalls"))
          .find((s) => s.sessionId === live.id && s.kind === "workflow-unstarted");
        return stall?.facts?.heldAt ? "held" : JSON.stringify(stall?.facts ?? null);
      }, { message: "the daemon's row should carry the Hold at once", timeout: 3_000 }).toBe("held");
      await expect(row).toContainText("Auto-submit held for this instruction. Submit now still starts it.", { timeout: 12_000 });
      await expect(row).not.toContainText("Starts automatically");
      await expect(row.getByRole("button", { name: /^Hold/ })).toHaveCount(0);
      await expect(row.getByRole("button", { name: /^Submit now/ })).toBeEnabled();
      await shoot(row, page, "07-row-held");
      expect(autoSubmitRecord(daemon, seeded.logicalKey)).toMatchObject({ state: "held" });

      // Foreman's start is refused for this instruction, even after the countdown would have run out.
      const refused = await foremanStart(daemon, live.id, expected);
      expect(refused.status).toBe(409);
      expect((await refused.json()).code).toBe("held");
      expect(await runsFor(daemon, live.id)).toEqual([]);

      await page.keyboard.press("Escape");
      const chip = await boundChip(page, daemon);
      await expect(chip).toHaveAccessibleDescription(
        `${ARTIFACT_ONLY}. Auto-submit held for this instruction. Click for ways to proceed.`);

      // The setting the countdown answers to sits under Settings > Foreman > Safety.
      await page.goto(`${daemon.baseURL}/#/settings/foreman`);
      await page.locator(".sc-controls").getByRole("tab", { name: "Safety" }).click();
      const toggle = page.getByRole("checkbox", { name: "Auto-submit idle bound workflows" });
      await expect(toggle).toBeVisible();
      await expect(toggle).toBeChecked();
      await shoot(page.locator('[data-anchor="foreman/auto-submit-unstarted-workflows"]'), page, "08-setting");
    } finally {
      release();
    }
  });
});
