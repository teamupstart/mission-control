import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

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
  task?: { title: string } | null;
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
async function dispatch(page: Page, daemon: DaemonHandle): Promise<SessionView> {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(OBJECTIVE);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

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

async function prepare(daemon: DaemonHandle): Promise<void> {
  await setFeatureFlag(daemon.baseURL, FLAG, true);
  await api(daemon, "/api/foreman/config", { enabled: true, mode: "live", repoAllowlist: [daemon.repo] }, "PUT");
  await api(daemon, "/api/away", { detectStalls: true, stallUnfinishedMinutes: 1 }, "PUT");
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
    await submit.click();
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

    await accept.click();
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
