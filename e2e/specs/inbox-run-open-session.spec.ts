import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { api, seedOwedRun, seedRoundLimitedRun, seedScopedCommandStop } from "../fixtures/round-limited-run.ts";
import { dispatch } from "../fixtures/session-control.ts";
import { serveStallPoll } from "../fixtures/stall-poll.ts";
import { V2_FAST, allowV2, askForWork, bindV2, capturer } from "../fixtures/workflow-v2.ts";
import type { Stall } from "../../src/shared/stall.ts";
import type { ReviewItem, ServerEvent, Session, Task } from "../../src/shared/types.ts";
import { V2_CARD_TITLES, v2CardDecision } from "../../src/shared/workflow-v2/cards.ts";
import { V2_CARD_KINDS } from "../../src/shared/workflow-v2/lists.ts";
import type { WorkflowRunSummary } from "../../src/shared/workflow.ts";

/**
 * What is at stake: every workflow card in the inbox leads to its session. Each kind of card is
 * drawn by the real daemon and its Open session button is pressed: the run card (needs you,
 * stalled, with the stage ledger), its snoozed row, the Workflows V2 card (all five types) and
 * its snoozed row, and the Stuck card about a run that is parked or not started, and its snoozed
 * row. A card whose session has gone says so instead, and one whose session is hibernated resumes
 * it first.
 */

// Tall enough that a screenshot holds a whole V2 card.
test.use({ legacyInbox: false, viewport: { width: 1280, height: 1100 }, daemonEnv: { ...V2_FAST, MISSION_WORKFLOW_STALL_MS: "3000" } });

const shot = capturer("open-session-button");
/** A focused list row keeps its tooltip open over the card, so focus is dropped first. */
async function capture(page: Page, target: Locator, name: string): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await shot(page, target, name);
}
const inboxOf = (page: Page) => page.getByRole("dialog", { name: "Attention inbox" });
const pane = (page: Page) => page.locator(".inbox-split-pane .inbox-item");
const runCard = (page: Page) => page.getByRole("region", { name: "Workflow run: E2E workflow fixes" });
const openButton = (card: Locator) => card.getByRole("button", { name: "Open session", exact: true });
const enable = (daemon: DaemonHandle, id: string) =>
  api(daemon, "/api/feature-flags", { kind: "flag", id, enabled: true }, "PUT");
/** Publishes the run again, so the daemon reads it with the flags and rows this test just set. */
const publish = (daemon: DaemonHandle, runId: string) => api(daemon, `/api/workflow-runs/${runId}/set-persona-directive`,
  { nodeId: "reviewer", requestId: "open-session", feedback: "E2E_DIRECTIVE_PASS_VERDICT" });

/** Open the inbox from a page that shows no session, so reaching one can only be the button's doing. */
async function openInbox(page: Page, daemon: DaemonHandle): Promise<Locator> {
  await page.goto(`${daemon.baseURL}/#/runs`);
  return showInbox(page);
}

async function showInbox(page: Page): Promise<Locator> {
  const inbox = inboxOf(page);
  await expect(async () => {
    if (!(await inbox.isVisible())) await page.getByRole("button", { name: /^Inbox, / }).click({ timeout: 3_000 });
    await expect(inbox).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

async function expectSessionOpened(page: Page, name: string): Promise<void> {
  await expect(inboxOf(page)).toBeHidden();
  await expect(page).toHaveURL(/#\/fleet/);
  await expect(page.locator("header.detail-head")).toContainText(name);
}

async function snooze(card: Locator): Promise<void> {
  await card.getByRole("button", { name: "Remind me later" }).click();
  await card.getByRole("group", { name: "Remind me later" }).getByRole("button").first().click();
}

async function snoozedRow(page: Page, daemon: DaemonHandle, name: RegExp): Promise<Locator> {
  const inbox = await openInbox(page, daemon);
  await inbox.getByRole("tab", { name: /^Snoozed/ }).click();
  await inbox.getByRole("option").first().click();
  return inbox.getByRole("region", { name });
}

/** Open session on a run card, then on the row it leaves on the Snoozed tab. */
async function pressOnRunCardAndSnoozedRow(page: Page, daemon: DaemonHandle, title: string): Promise<void> {
  await openInbox(page, daemon);
  await openButton(runCard(page)).click();
  await expectSessionOpened(page, title);

  await openInbox(page, daemon);
  await snooze(runCard(page));
  await expect(runCard(page)).toBeHidden();
  const row = await snoozedRow(page, daemon, /^Snoozed: .* E2E workflow fixes$/);
  await capture(page, row, "snoozed-run-row");
  await openButton(row).click();
  await expectSessionOpened(page, title);
}

const RUN_SESSION = "Hold a Session for the Workflow Fixes Spec";

test("a run that needs you opens its session, from the card and its snoozed row", async ({ dashboard: page, daemon }) => {
  const { runId } = await seedRoundLimitedRun(page, daemon);
  await enable(daemon, "workflow-inbox-cards");
  await publish(daemon, runId);
  await openInbox(page, daemon);
  await expect(runCard(page)).toContainText("Needs a decision");
  await capture(page, runCard(page), "run-card");
  await pressOnRunCardAndSnoozedRow(page, daemon, RUN_SESSION);
});

test("a stalled run opens its session", async ({ dashboard: page, daemon }) => {
  const { runId } = await seedOwedRun(page, daemon);
  await enable(daemon, "workflow-inbox-cards");
  withDaemonDb(daemon, (db) => db.prepare(`UPDATE workflow_runs SET status = 'waiting_for_new_head',
    current_phase = 'waiting_for_new_head', gate_state_json = NULL, updated_at = ? WHERE id = ?`).run(Date.now(), runId));
  await publish(daemon, runId);
  await openInbox(page, daemon);
  await expect(runCard(page)).toContainText("Stalled for", { timeout: 45_000 });
  await capture(page, runCard(page), "stalled-run-card");
  await openButton(runCard(page)).click();
  await expectSessionOpened(page, RUN_SESSION);
});

test("a run card with the stage ledger opens its session", async ({ dashboard: page, daemon }) => {
  await seedScopedCommandStop(page, daemon);
  await openInbox(page, daemon);
  await expect(runCard(page).getByRole("region", { name: "Stage progress" })).toBeVisible();
  await capture(page, runCard(page), "stage-ledger-card");
  await openButton(runCard(page)).click();
  await expectSessionOpened(page, RUN_SESSION);
});

/** A V2 run that has used its repair rounds and is asking, about the session "Fix the parser". */
async function askingV2(page: Page, daemon: DaemonHandle): Promise<Session> {
  await allowV2(daemon);
  const session = await bindV2(daemon, "Fix the parser", {
    name: "Ship with review", maxRepairRounds: 1, judgeRepairPolicy: { maxRounds: 40, exhaustion: "pause" },
    stages: [[{ name: "Never satisfied", marker: "E2E_FAIL_VERDICT" }]],
  });
  await askForWork(daemon, session);
  await expect(page.getByRole("button", { name: /^Inbox, [1-9]\d* to answer/ })).toBeVisible({ timeout: 120_000 });
  return session;
}

test("a Workflows V2 card opens its session, from the card and its snoozed row", async ({ dashboard: page, daemon }) => {
  await askingV2(page, daemon);
  const inbox = await openInbox(page, daemon);
  await expect(inbox.getByRole("radio")).toHaveCount(4);
  await expect(openButton(pane(page))).toHaveCount(1);
  await capture(page, pane(page), "v2-card");
  await openButton(pane(page)).click();
  await expectSessionOpened(page, "Fix the parser");

  await openInbox(page, daemon);
  await inbox.getByRole("button", { name: /^Remind me later/ }).first().click();
  await inbox.getByRole("button", { name: /^Remind me (at|tomorrow|[A-Z])/ }).click();
  const row = await snoozedRow(page, daemon, /^Snoozed: Repair rounds used up$/);
  await capture(page, row, "v2-snoozed-row");
  await openButton(row).click();
  await expectSessionOpened(page, "Fix the parser");
});

type Stream = Window & { runStream: EventSource; runs: Map<string, WorkflowRunSummary>; reviews: Map<string, ReviewItem> };

/** Keeps the dashboard's event stream, and what it carried, for a test that sends its own events. */
async function holdStream(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Native = window.EventSource;
    window.EventSource = class extends Native {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url) !== "/events") return;
        const held = window as unknown as Stream;
        held.runStream = this;
        held.runs = new Map();
        held.reviews = new Map();
        // The run summaries and cards the dashboard holds, which no route serves in this shape.
        this.addEventListener("message", (message) => {
          const event = JSON.parse((message as MessageEvent<string>).data) as ServerEvent;
          if (event.type === "snapshot") {
            for (const run of event.workflowRunSummaries) held.runs.set(run.id, run);
            for (const review of event.reviews) held.reviews.set(review.id, review);
          }
          if (event.type === "workflow_run_upsert") held.runs.set(event.run.id, event.run);
          if (event.type === "review_upsert") held.reviews.set(event.review.id, event.review);
        });
      }
    };
  });
  await page.reload();
}

/** Stop hearing the daemon, and return the way to tell the dashboard something in its place. */
async function takeOverStream(page: Page) {
  await page.evaluate(() => (window as unknown as Stream).runStream.close());
  return (event: ServerEvent) => page.evaluate((data) => {
    (window as unknown as Stream).runStream.dispatchEvent(new MessageEvent("message", { data }));
  }, JSON.stringify(event));
}

// The daemon files all five card types through `v2CardDecision`. Raising each for real takes five
// different failures, so the one card it did raise is sent again as each type, built the same way.
test("every Workflows V2 card type on a running session opens it", async ({ dashboard: page, daemon }) => {
  await holdStream(page);
  const session = await askingV2(page, daemon);
  await expect((await openInbox(page, daemon)).getByRole("radio")).toHaveCount(4);
  const filed = await page.evaluate((id) => [...(window as unknown as Stream).reviews.values()]
    .find((review) => review.sessionId === id && review.status === "pending"), session.id);
  expect(filed, "the dashboard should hold the asking card").toBeTruthy();
  const send = await takeOverStream(page);

  for (const kind of V2_CARD_KINDS) {
    const decision = v2CardDecision(kind, filed!.decisions![0]!.question);
    await send({
      type: "review_upsert",
      review: { ...filed!, title: V2_CARD_TITLES[kind], body: `A "${V2_CARD_TITLES[kind]}" card, sent by the test.`, decisions: [decision] },
    });
    await openInbox(page, daemon);
    await expect(pane(page)).toContainText(V2_CARD_TITLES[kind]);
    await expect(pane(page).getByRole("radio")).toHaveCount(decision.options.length);
    await capture(page, pane(page), `v2-type-${kind}`);
    await openButton(pane(page)).click();
    await expectSessionOpened(page, "Fix the parser");
  }
});

/** A V2 card that is asking, its run summary and filed card, and a second session the run can go on in. */
async function askingV2WithAnother(page: Page, daemon: DaemonHandle) {
  await holdStream(page);
  const session = await askingV2(page, daemon);
  const other = await dispatch(daemon, "Carry on the parser");
  await expect((await openInbox(page, daemon)).getByRole("radio")).toHaveCount(4);
  const held = await page.evaluate((id) => {
    const stream = window as unknown as Stream;
    return {
      run: [...stream.runs.values()].find((candidate) => candidate.sessionId === id && candidate.attention),
      card: [...stream.reviews.values()].find((review) => review.sessionId === id && review.status === "pending"),
    };
  }, session.id);
  expect(held.run, "the dashboard should hold the asking run's summary").toBeTruthy();
  expect(held.card, "the dashboard should hold the asking card").toBeTruthy();
  return { session, other, run: held.run!, card: held.card! };
}

/** The same card, put aside with "Remind me later". */
const snoozedCard = (card: ReviewItem): ReviewItem => {
  const now = Date.now();
  return { ...card, status: "snoozed", snooze: { at: now, until: now + 60 * 60_000, mode: "hold", optionId: null, remindedAt: null, instructed: true } };
};

test("a V2 card whose run went on in another session opens that one, from the card and its snoozed row", async ({ dashboard: page, daemon }) => {
  const { other, run, card } = await askingV2WithAnother(page, daemon);
  const otherTask = (await api<Task[]>(daemon, "/api/tasks")).find((candidate) => candidate.sessionId === other.id)!;
  const send = await takeOverStream(page);
  await send({ type: "workflow_run_upsert", run: { ...run, sessionId: other.id, noteKey: other.agentSessionId! } });

  await openInbox(page, daemon);
  await openButton(pane(page)).click();
  await expectSessionOpened(page, "Carry on the parser");

  await send({ type: "review_upsert", review: snoozedCard(card) });
  const row = () => snoozedRow(page, daemon, /^Snoozed: Repair rounds used up$/);
  await openButton(await row()).click();
  await expectSessionOpened(page, "Carry on the parser");

  // The session it went on in has ended, while the one that asked is still here. Neither the
  // card nor its row may fall back to that older one.
  await send({ type: "session_remove", id: other.id });
  const gone = await row();
  await expect(gone).toContainText("Session ended");
  await expect(openButton(gone)).toBeDisabled();
  await send({ type: "review_upsert", review: card });
  await openInbox(page, daemon);
  await expect(pane(page)).toContainText("Session ended");
  await expect(openButton(pane(page))).toBeDisabled();
  await send({ type: "review_upsert", review: snoozedCard(card) });

  // That session is hibernated instead.
  await send({
    type: "task_upsert",
    task: {
      ...otherTask, status: "hibernated", sessionId: null,
      hibernation: {
        sessionId: other.id, runtime: "sdk", agentSessionId: other.agentSessionId!, noteKey: other.agentSessionId!,
        permissionMode: null, checkout: null, hibernatedAt: Date.now(), blocker: null, failure: null,
      },
    },
  });
  await page.route(`**/api/tasks/${otherTask.id}/resume`, (route) =>
    route.fulfill({ status: 409, json: { ok: false, error: "It is already resuming." } }));
  const asleep = await row();
  await asleep.getByRole("button", { name: "Resume session" }).click();
  await expect(asleep.getByRole("alert").filter({ hasText: "It is already resuming." })).toBeVisible();
});

/**
 * A V2 card left open after its session ended. The daemon withdraws it soon after for a task it
 * launched, so the event stream is closed here and the test sends the dashboard its own events.
 */
async function endedV2Card(page: Page, daemon: DaemonHandle) {
  await holdStream(page);
  const session = await askingV2(page, daemon);
  const other = await dispatch(daemon, "Carry on the parser");
  const task = (await api<Task[]>(daemon, "/api/tasks")).find((candidate) => candidate.sessionId === session.id)!;
  const inbox = await openInbox(page, daemon);
  await expect(inbox.getByRole("radio")).toHaveCount(4);
  const run = await page.evaluate((id) => [...(window as unknown as Stream).runs.values()]
    .find((candidate) => candidate.sessionId === id && candidate.attention), session.id);
  expect(run, "the dashboard should hold the asking run's summary").toBeTruthy();
  await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/send`, { text: "E2E_EXIT_SDK_PROCESS", submit: true, origin: "human" });
  await expect(pane(page)).toContainText("The session this run is about has ended.");
  const send = await takeOverStream(page);
  return { session, other, task, run: run!, send };
}

test("a V2 card whose session ended says so, and opens the session the run goes on in", async ({ dashboard: page, daemon }) => {
  const { other, run, send } = await endedV2Card(page, daemon);
  await expect(pane(page)).toContainText("Session ended");
  await expect(openButton(pane(page))).toBeDisabled();
  await capture(page, pane(page), "v2-card-session-ended");

  await send({ type: "workflow_run_upsert", run: { ...run, sessionId: other.id, noteKey: other.agentSessionId! } });
  await expect(pane(page)).not.toContainText("Session ended");
  await openButton(pane(page)).click();
  await expectSessionOpened(page, "Carry on the parser");
});

// No build of the daemon hibernates a session while a run is open or a question waits, so the
// record is sent to the dashboard here and Resume's route is answered by the test.
test("a V2 card whose session is hibernated resumes it, then opens it", async ({ dashboard: page, daemon }) => {
  const { session, task, send } = await endedV2Card(page, daemon);
  await send({ type: "session_remove", id: session.id });
  await send({
    type: "task_upsert",
    task: {
      ...task, status: "hibernated", sessionId: null,
      hibernation: {
        sessionId: session.id, runtime: "sdk", agentSessionId: session.agentSessionId!, noteKey: session.agentSessionId!,
        permissionMode: null, checkout: null, hibernatedAt: Date.now(), blocker: null, failure: null,
      },
    },
  });
  const crashes: Error[] = [];
  page.on("pageerror", (error) => crashes.push(error));
  let release!: () => void;
  const resumed = new Promise<void>((resolve) => { release = resolve; });
  let attempts = 0;
  await page.route(`**/api/tasks/${task.id}/resume`, async (route) => {
    attempts += 1;
    if (attempts === 1) return route.abort("connectionfailed");
    if (attempts === 2) return route.fulfill({ status: 409, json: { ok: false, error: "It is already resuming." } });
    await resumed;
    return route.fulfill({ json: { ok: true, task: { ...task, sessionId: session.id } } });
  });

  await expect(pane(page)).toContainText("The session this run is about is hibernated.");
  const resume = pane(page).getByRole("button", { name: "Resume session" });
  await capture(page, pane(page), "v2-card-session-hibernated");
  // The request never reaches the daemon: the button comes back, and the card says why.
  await resume.click();
  await expect(pane(page).getByRole("alert")).toHaveText("Failed to fetch");
  await expect(resume).toBeEnabled();

  await resume.click();
  await expect(pane(page).getByRole("alert")).toHaveText("It is already resuming.");

  await resume.click();
  await expect(pane(page).getByRole("button", { name: "Resuming…" })).toBeDisabled();
  release();
  await send({ type: "session_upsert", session: { ...session, state: "idle" } });
  await expectSessionOpened(page, "Fix the parser");
  expect(crashes).toEqual([]);
});

const STUCK_RUNS = [
  {
    what: "a parked run", shots: ["stuck-card", "snoozed-stuck-row"],
    stall: (): Omit<Stall, "sessionId"> => ({
      kind: "workflow-parked", forMs: 21 * 60_000, reason: "Ship with review is parked", fingerprint: "parked",
      facts: { kind: "workflow-parked", runId: "run-parked", workflowName: "Ship with review", status: "waiting_for_session",
        round: 2, resubmittable: true, unpushedCommits: 0, externalSource: null },
    }),
  },
  {
    what: "a run that has not started", shots: ["unstarted-stuck-card", "snoozed-unstarted-stuck-row"],
    stall: (): Omit<Stall, "sessionId"> => ({
      kind: "workflow-unstarted", forMs: 21 * 60_000, reason: "Ship with review has not started", fingerprint: "unstarted",
      facts: { kind: "workflow-unstarted", bindingId: "binding-unstarted", workflowVersionId: "version-unstarted",
        workflowName: "Ship with review", workflowVersion: 1, episodeKey: "episode", generation: 1, cause: "artifact_only",
        mode: "auto", dueAt: null, heldAt: null, refusal: null, refusalCode: null, objective: "Fix the parser",
        foremanRunning: true, completedAt: Date.now() - 21 * 60_000 },
    }),
  },
];

for (const { what, shots: [cardShot, rowShot], stall } of STUCK_RUNS) {
  test(`a Stuck card about ${what} opens its session, from the card and its snoozed row`, async ({ dashboard: page, daemon }) => {
    const session = await dispatch(daemon, "Fix the parser");
    // A declared blocker keeps the session out of Idle's Stalled section, so its stall is a Stuck card.
    const blocked = await fetch(`${daemon.baseURL}/mcp/blocker`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
      body: JSON.stringify({ env: {}, sessionId: session.id, kind: "dependency", reason: "waiting on schema review", waitingOn: "platform", resumeWhen: "review lands" }),
    });
    expect(blocked.status).toBe(200);
    const raised = stall();
    await serveStallPoll(page, () => [{ sessionId: session.id, ...raised }]);
    const card = () => inboxOf(page).getByRole("region", { name: "Fix the parser is stuck" });
    await openInbox(page, daemon);
    await expect(card()).toBeVisible({ timeout: 45_000 });
    await capture(page, card(), cardShot!);
    await openButton(card()).click();
    await expectSessionOpened(page, "Fix the parser");

    await openInbox(page, daemon);
    await snooze(card());
    const row = await snoozedRow(page, daemon, /^Snoozed: Fix the parser is stuck$/);
    await capture(page, row, rowShot!);
    await openButton(row).click();
    await expectSessionOpened(page, "Fix the parser");
  });
}
