import { ladderDetail } from "./helpers/workflow-ladder.ts";
// What is at stake: one inbox fold and one Board ordering, in shared code the dashboard and the
// daemon can both load.
//
// These pin what each figure derived from the fold (`inboxFigures`) and the column assignment
// (`boardColumnCounts`, `orderBoard`) counts, what an Inbox category that is off removes (and
// what it never removes), and that `@shared/inbox` stays loadable by the daemon: no `node:`
// built-in and no React reach it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReviewItem, Session, SessionBlocker, Task } from "../src/shared/types.ts";
import { pipelineRunKeyOf, type PipelineCommission, type PipelineRun } from "../src/shared/pipeline.ts";
import type { Stall } from "../src/shared/stall.ts";
import type { VoiceReplyItem } from "../src/shared/voice-replies.ts";
import { BLOCKED_PLACEMENTS, UI_CONFIG_DEFAULTS } from "../src/shared/protocol.ts";
import { RESIDENT_OPERATOR_PAUSE_REASON, type ResidentRunSummary } from "../src/shared/residents.ts";
import {
  blockedDrawingOf,
  boardColumnCount,
  boardColumnCounts,
  attentionDismissalKeys,
  foldAttention,
  foldWhileDismissalsUnknown,
  INBOX_CATEGORIES,
  INBOX_CATEGORY_OF_KIND,
  inboxFigures,
  launchFailureItemId,
  orderBoard,
  orderSessions,
  type AttentionFold,
  type AttentionInput,
  type AttentionItem,
  type InboxCategory,
} from "../src/shared/inbox/index.ts";
import { mkEnsembleSummary, mkSession, mkTask, mkTaskSummary } from "./helpers/session-fixture.ts";
import { mkReport } from "./helpers/report-fixture.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function review(over: Partial<ReviewItem> & { id: string; sessionId: string }): ReviewItem {
  return {
    kind: "input",
    title: "Which parser?",
    body: "Which parser should I use?",
    status: "pending",
    response: null,
    createdAt: 1000,
    resolvedAt: null,
    ...over,
  };
}

function stall(sessionId: string): Stall {
  return {
    sessionId,
    kind: "unfinished-work",
    forMs: 21 * 60_000,
    reason: "idle 21m with work unfinished",
    facts: { kind: "unfinished-work", task: { id: "t-1", title: "Fix it" }, queueOpen: 0 },
    fingerprint: '{"kind":"unfinished-work","task":{"id":"t-1","title":"Fix it"},"queueOpen":0}',
  };
}

function commission(over: Partial<PipelineCommission> = {}): PipelineCommission {
  return {
    id: "commission-1", taskId: "pipeline-task", provider: "ai-conductor", repoRoot: "/repo",
    correlationId: "commission-1", lifecycle: "authoring", attempts: [], activeAttempt: 1, steps: [],
    currentStep: null, tier: null, track: null, project: null, authoringWorktree: null,
    authoringBranch: null, planSlug: null, handoff: null, linkedRun: null, blocker: null, error: null,
    createdAt: 1, updatedAt: 1, readinessRequired: true,
    readiness: {
      status: "blocked", code: "authentication_required", summary: "GitHub authentication is required",
      checkedCapabilities: ["gh"], retryable: true, remedy: "Authenticate GitHub", diagnostic: null,
      fingerprint: "blocked", permitted: false, checkedAt: "2026-09-04T12:00:00.000Z",
    },
    ...over,
  };
}

/** A dispatch that never started, failed at `at` for `error`. */
function failedLaunch(id: string, at: number, over: Partial<Task> = {}): Task {
  return mkTask({
    id,
    kind: "chat",
    title: "Plan the skins work",
    status: "failed",
    sessionId: null,
    error: "git fetch origin failed",
    launchFailure: { at, phase: "prepare", dismissedAt: null, reportTaskId: null, residentProfileId: null, sessionKept: false },
    ...over,
  });
}

function haltedRun(slug: string, updatedAt: number): PipelineRun {
  return {
    provider: "ai-conductor", repoRoot: "/repo", slug, worktree: `/repo/.worktrees/${slug}`,
    tier: "L", track: "technical", steps: [], lastStep: null,
    halt: { class: "needs-human", reason: "the build review found two blocking defects" },
    group: "halted", prUrl: null, costTokens: null, updatedAt,
  };
}

function base(over: Partial<AttentionInput>): AttentionInput {
  return { sessions: [], reviews: [], ensembles: [], ...over };
}

/** The invariant every figure set keeps, whatever the fold left out. */
function assertSplit(figures: ReturnType<typeof inboxFigures>, fold: AttentionFold) {
  assert.equal(figures.asks, fold.total);
  assert.equal(figures.blocking + figures.stillWorking, figures.asks);
  assert.equal(figures.unreadReports, fold.toRead);
}

// ---- inboxFigures ----

test("a session holding two questions and a plan form adds 3 asks, all held by that session", () => {
  const asking = mkSession({ id: "s-ask", name: "Asking", state: "idle", pendingReviews: 3 });
  const fold = foldAttention(base({
    sessions: [asking],
    reviews: [
      review({ id: "q-1", sessionId: "s-ask" }),
      review({ id: "q-2", sessionId: "s-ask", createdAt: 1100 }),
      review({ id: "form", sessionId: "s-ask", kind: "plan-decisions", waitMode: "message", createdAt: 1200 }),
    ],
  }));
  const figures = inboxFigures(fold);
  assertSplit(figures, fold);
  assert.equal(figures.asks, 3);
  assert.equal(figures.blocking, 3);
  assert.equal(figures.stillWorking, 0);
  assert.equal(figures.snoozed, 0);
  assert.deepEqual([...figures.bySession], [["s-ask", { blocking: 3, stillWorking: 0 }]]);
});

test("a message-mode question whose agent is still working counts as still working, a stopped one as blocking", () => {
  const working = mkSession({ id: "s-working", name: "Working", state: "working", openQuestions: 1 });
  const stopped = mkSession({ id: "s-stopped", name: "Stopped", state: "idle", openQuestions: 1 });
  const fold = foldAttention(base({
    sessions: [working, stopped],
    reviews: [
      review({ id: "q-working", sessionId: "s-working", waitMode: "message" }),
      review({ id: "q-stopped", sessionId: "s-stopped", waitMode: "message" }),
    ],
  }));
  const figures = inboxFigures(fold, { snoozedQuestions: 2 });
  assertSplit(figures, fold);
  assert.equal(figures.asks, 2);
  assert.equal(figures.stillWorking, 1);
  assert.equal(figures.blocking, 1);
  assert.equal(figures.snoozed, 2, "a passed snoozed-question count is reported and never counted in asks");
  assert.deepEqual(figures.bySession.get("s-working"), { blocking: 0, stillWorking: 1 });
  assert.deepEqual(figures.bySession.get("s-stopped"), { blocking: 1, stillWorking: 0 });
});

test("a plan form stays blocking while its agent keeps working past a question beside it", () => {
  const working = mkSession({ id: "s-working", name: "Working", state: "working", openQuestions: 2 });
  const fold = foldAttention(base({
    sessions: [working],
    reviews: [
      review({ id: "q", sessionId: "s-working", waitMode: "message" }),
      review({ id: "form", sessionId: "s-working", kind: "plan-decisions", waitMode: "message", createdAt: 1100 }),
    ],
  }));
  const figures = inboxFigures(fold);
  assertSplit(figures, fold);
  assert.equal(figures.asks, 2);
  assert.equal(figures.stillWorking, 1, "the question its agent works past");
  assert.equal(figures.blocking, 1, "the filed plan form its agent has stopped on");
  assert.deepEqual(Object.fromEntries(figures.bySession), { "s-working": { blocking: 1, stillWorking: 1 } });
});

test("a question its agent waits on inside the call stays blocking while that agent keeps working past another", () => {
  const working = mkSession({ id: "s-working", name: "Working", state: "working", openQuestions: 2 });
  const fold = foldAttention(base({
    sessions: [working],
    reviews: [
      // No waitMode: the agent asked inside its tool call and waits there for the answer.
      review({ id: "q-call", sessionId: "s-working" }),
      review({ id: "q-message", sessionId: "s-working", waitMode: "message", createdAt: 1100 }),
    ],
  }));
  const figures = inboxFigures(fold);
  assertSplit(figures, fold);
  assert.equal(figures.asks, 2);
  assert.equal(figures.blocking, 1, "the call-mode question its agent waits on");
  assert.equal(figures.stillWorking, 1, "the message-mode question its agent works past");
  assert.deepEqual(Object.fromEntries(figures.bySession), { "s-working": { blocking: 1, stillWorking: 1 } });
});

test("a resident's question reads as still working until its operator pauses it, as the fold orders it", () => {
  const resident = mkSession({
    id: "s-resident", name: "Resident", state: "idle", openQuestions: 1,
    task: mkTaskSummary({ id: "resident-task", kind: "resident" }),
  });
  const stopped = mkSession({ id: "s-stopped", name: "Stopped", state: "idle", openQuestions: 1 });
  const input = base({
    sessions: [resident, stopped],
    reviews: [
      // The resident's question is the older one, so only its agent's reading can put it second.
      review({ id: "q-resident", sessionId: "s-resident", waitMode: "message", createdAt: 1000 }),
      review({ id: "q-stopped", sessionId: "s-stopped", waitMode: "message", createdAt: 2000 }),
    ],
  });
  // Running: the resident keeps working past its question, so the stopped session's row leads.
  const runningFold = foldAttention(input);
  assert.deepEqual(runningFold.items.map((item) => item.id), ["reviews:s-stopped", "reviews:s-resident"]);
  const running = inboxFigures(runningFold);
  assertSplit(running, runningFold);
  assert.equal(running.stillWorking, 1);
  assert.equal(running.blocking, 1);

  // Paused by its operator: both have stopped, so the older question leads, and it counts as blocking.
  const residentRuns = [{
    taskId: "resident-task", loopState: "paused", pauseReason: RESIDENT_OPERATOR_PAUSE_REASON,
  } as unknown as ResidentRunSummary];
  const pausedFold = foldAttention({ ...input, residentRuns });
  assert.deepEqual(pausedFold.items.map((item) => item.id), ["reviews:s-resident", "reviews:s-stopped"]);
  // The fold carries the pause it ordered by on the row, and the figures read it there.
  assert.deepEqual(
    pausedFold.items.map((item) => item.kind === "session_reviews" && item.residentPaused),
    [true, false],
  );
  const paused = inboxFigures(pausedFold);
  assertSplit(paused, pausedFold);
  assert.equal(paused.stillWorking, 0);
  assert.equal(paused.blocking, 2);
  assert.deepEqual(paused.bySession.get("s-resident"), { blocking: 1, stillWorking: 0 });
});

test("pipeline rows count 1 each, and a lifecycle row is held by every session of its task and no other", () => {
  const host = mkSession({
    id: "pipeline-host", name: "Pipeline host", state: "awaiting_input",
    task: mkTaskSummary({ id: "pipeline-task", kind: "pipeline" }),
  });
  const sibling = mkSession({
    id: "pipeline-sibling", name: "Pipeline sibling", state: "working",
    task: mkTaskSummary({ id: "pipeline-task", kind: "pipeline" }),
  });
  const unrelated = mkSession({
    id: "unrelated", name: "Unrelated", state: "working",
    task: mkTaskSummary({ id: "other-task", kind: "pipeline" }),
  });
  const input = base({
    sessions: [host, sibling, unrelated],
    pipelineCommissions: [commission()],
    pipelineRuns: [haltedRun("one", 5), haltedRun("two", 6)],
  });
  const fold = foldAttention(input);
  assert.deepEqual(fold.items.map((item) => item.kind), ["pipeline_commission", "pipeline_halt", "pipeline_halt"]);
  // The row carries the sessions of its task it claimed, and the figures attribute it to those.
  const lifecycle = fold.items[0]!;
  assert.deepEqual(lifecycle.kind === "pipeline_commission" && lifecycle.sessionIds, ["pipeline-host", "pipeline-sibling"]);
  const figures = inboxFigures(fold);
  assertSplit(figures, fold);
  assert.equal(figures.asks, 3);
  assert.deepEqual(Object.fromEntries(figures.bySession), {
    "pipeline-host": { blocking: 1, stillWorking: 0 },
    "pipeline-sibling": { blocking: 1, stillWorking: 0 },
  });
});

// ---- Inbox categories ----

/**
 * One row of every kind, with every session that a row claims painted amber, so a row set aside
 * that stopped claiming its session would show up as an extra Waiting on you row.
 */
function everyKind(): AttentionInput {
  return base({
    sessions: [
      mkSession({
        id: "s-control", name: "Control", state: "awaiting_input",
        sessionControlRequest: { id: "control", reason: "Help another session", requestedAt: 1 },
      }),
      mkSession({ id: "s-ask", name: "Asking", state: "idle" }),
      mkSession({
        id: "s-menu", name: "Menu",
        paneDialog: { options: [], highlighted: 0, prompt: "Allow?" } as Session["paneDialog"],
      }),
      mkSession({ id: "s-amber", name: "Amber", state: "awaiting_input" }),
      mkSession({
        id: "s-pipe", name: "Pipe", state: "awaiting_input",
        task: mkTaskSummary({ id: "pipeline-task", kind: "pipeline" }),
      }),
      mkSession({ id: "s-stuck", name: "Stuck", state: "awaiting_input" }),
      mkSession({
        id: "s-overflow", name: "Overflow", state: "idle",
        contextNotice: { kind: "turn_overflow", message: "This turn stopped: the request was too long.", at: 3 },
      }),
    ],
    reviews: [
      review({ id: "q-1", sessionId: "s-ask" }),
      review({ id: "q-2", sessionId: "s-ask", createdAt: 1100 }),
      // A workflow library approval card whose requesting session has gone keeps its own row.
      review({ id: "card-1", sessionId: "s-gone", decisions: [{ id: "workflow-authoring", question: "Publish version 1?", options: [
        { id: "apply", label: "Publish v1" }, { id: "decline", label: "Don't publish" },
      ] }] }),
    ],
    workflowRuns: [{ ...ladderDetail("changes").summary, id: "wf", sessionId: "s-ask",
      attention: { need: "owed", cause: "waiting", since: 1000, stopKey: "wf:owed:review:2" } }],
    stalls: [stall("s-stuck")],
    ensembles: [
      mkEnsembleSummary({ id: "run-stuck", status: "finalizing", error: "ref vanished" }),
      mkEnsembleSummary({ id: "run-decide", status: "awaiting_decision" }),
    ],
    pipelineCommissions: [commission()],
    pipelineRuns: [haltedRun("halted", 5)],
    reports: [mkReport({ id: "rep-1", sessionId: "s-amber" }), mkReport({ id: "rep-2", sessionId: "s-amber", createdAt: 2 })],
    voiceReplies: [mkVoiceReply("req-1", "session:s-amber")],
    tasks: [failedLaunch("t-failed", 10)],
    launchFailures: true,
    worktreeCleanupAttention: {
      issues: [
        {
          id: "task:t-dirty",
          targetKind: "task-checkout",
          sweepClass: "task-checkout",
          ownership: {
            kind: "task",
            taskId: "t-dirty",
            taskTitle: "Dirty task",
            taskStatus: "done",
            completed: true,
            active: false,
            terminal: true,
            sessionId: null,
            prUrl: null,
            prNumber: null,
            prState: null,
          },
          label: "Dirty task",
          repoName: "app",
          repoRoot: "/repo/app",
          branch: "feat/dirty",
          path: "/tmp/wt/t-dirty",
          slotOrdinal: null,
          checkoutCount: 1,
          diskBytes: 4096,
          reason: "checkout has uncommitted changes",
          risks: ["local-changes"],
          blockingFiles: [],
          blockingFilesTotal: 0,
          unpushedCommits: [],
          unpushedCommitsTotal: 0,
          cleanable: true,
          defaultSelected: true,
          detectedAt: 1000,
        },
      ],
      pendingQuestion: null,
      qaHistory: [],
      savedSelectedIds: null,
      resurfaceRevision: 0,
      lastSweepAt: 1000,
    },
    systemNotifications: [{
      id: "database-backup:scheduled", source: "database-backup", key: "scheduled", sourceLabel: "Database backup",
      title: "Scheduled database backup failed", summary: "The backup folder is not writable.", details: null,
      fingerprint: "EACCES", occurrenceRevision: 1, occurrenceCount: 1, firstSeenAt: 1000, lastSeenAt: 1000,
      settingsLink: null, canFix: true, canRetry: false, remediationTaskId: null, remediationSessionId: null,
    }],
  });
}

function mkVoiceReply(id: string, speakerKey: string): VoiceReplyItem {
  return {
    id, sessionId: speakerKey.slice("session:".length), taskId: null, repository: null,
    author: { key: speakerKey, name: "Amber", residentProfileId: null }, voiceId: "supertonic-3/F1", channel: "voice",
    text: "CI is green.", truncated: false, playable: true, filedAt: 5, followUpTaskId: null,
  };
}

function counted(items: readonly AttentionItem[]): number {
  return items.reduce((sum, item) =>
    item.kind === "agent_reports" || item.kind === "voice_replies" ? sum : sum + (item.kind === "session_reviews" ? item.reviews.length : 1), 0);
}

function reportsIn(items: readonly AttentionItem[]): number {
  return items.reduce((sum, item) => (item.kind === "agent_reports" ? sum + item.reports.length
    : item.kind === "voice_replies" ? sum + item.replies.length : sum), 0);
}

test("every category defaults on: an empty record and an all-true record fold as no record does", () => {
  const all = foldAttention(everyKind());
  // One row of every kind, so the cases below remove something real for every category.
  assert.equal(new Set(all.items.map((item) => item.kind)).size, Object.keys(INBOX_CATEGORY_OF_KIND).length);
  assert.deepEqual(foldAttention({ ...everyKind(), categories: {} }), all);
  const on = Object.fromEntries(INBOX_CATEGORIES.map((category) => [category, true]));
  assert.deepEqual(foldAttention({ ...everyKind(), categories: on }), all);
});

/**
 * The rows each category owns in `everyKind`, written out by hand rather than read from
 * `INBOX_CATEGORY_OF_KIND`, so a row moved to the wrong category fails here.
 */
const OWNED_ROWS: Record<InboxCategory, { kinds: AttentionItem["kind"][]; ids: string[] }> = {
  sessionControl: { kinds: ["session_control_request"], ids: ["control-request:control"] },
  parkedMenus: { kinds: ["session_dialog"], ids: ["dialog:s-menu"] },
  ensembleGates: { kinds: ["ensemble_decision", "parked_finalization"], ids: ["ensemble-decision:run-decide", "finalization:run-stuck"] },
  pipelines: { kinds: ["pipeline_commission", "pipeline_halt"], ids: ["pipeline-commission:commission-1", `pipeline-halt:${pipelineRunKeyOf(haltedRun("halted", 5))}`] },
  workflowRuns: { kinds: ["workflow_run"], ids: ["workflow-run:wf"] },
  stuck: { kinds: ["session_stuck"], ids: ["stuck:s-stuck"] },
  waitingOnYou: { kinds: ["session_blocked"], ids: ["blocked:s-amber"] },
  worktreeCleanup: { kinds: ["worktree_cleanup"], ids: ["worktree-cleanup"] },
  systemAlerts: { kinds: ["system_alert"], ids: ["system-alert:database-backup:scheduled"] },
  replies: { kinds: ["voice_replies"], ids: ["voice-replies:session:s-amber"] },
  reports: { kinds: ["agent_reports"], ids: ["agent-reports:session:s-amber"] },
};

test("the category of every row kind is the one the plan names", () => {
  for (const category of INBOX_CATEGORIES) {
    for (const kind of OWNED_ROWS[category].kinds) assert.equal(INBOX_CATEGORY_OF_KIND[kind], category, kind);
  }
  assert.equal(INBOX_CATEGORY_OF_KIND.session_reviews, null);
  assert.equal(INBOX_CATEGORY_OF_KIND.authoring_card, null);
});

for (const category of INBOX_CATEGORIES) {
  test(`turning ${category} off removes exactly its rows and their figure, and nothing else`, () => {
    const all = foldAttention(everyKind());
    const off = foldAttention({ ...everyKind(), categories: { [category]: false } satisfies Partial<Record<InboxCategory, boolean>> });
    const owned = new Set(OWNED_ROWS[category].ids);
    const removed = all.items.filter((item) => owned.has(item.id));
    assert.deepEqual(removed.map((item) => item.id), OWNED_ROWS[category].ids, `the fixture has every ${category} row`);
    assert.deepEqual(removed.map((item) => item.kind), OWNED_ROWS[category].kinds);
    // Exactly the rest, in the same order: a session whose row was set aside is still claimed,
    // so the backstop drew no new Waiting on you row in its place.
    assert.deepEqual(off.items.map((item) => item.id), all.items.filter((item) => !owned.has(item.id)).map((item) => item.id));
    assert.deepEqual(off.items, all.items.filter((item) => !owned.has(item.id)));
    assert.equal(off.total, all.total - counted(removed));
    assert.equal(off.toRead, all.toRead - reportsIn(removed));
    const figures = inboxFigures(off);
    assertSplit(figures, off);
    if (category === "reports" || category === "replies") {
      assert.equal(figures.asks, all.total, "reports and Replies are never an action");
      assert.equal(figures.unreadReports, all.toRead - reportsIn(removed));
    } else {
      assert.equal(figures.unreadReports, all.toRead, "an action category leaves the unread count alone");
    }
  });
}

test("each session-owned ask is held by its own session", () => {
  const fold = foldAttention(everyKind());
  const figures = inboxFigures(fold);
  assertSplit(figures, fold);
  assert.deepEqual(Object.fromEntries(figures.bySession), {
    "s-ask": { blocking: 3, stillWorking: 0 },
    "s-control": { blocking: 1, stillWorking: 0 },
    "s-menu": { blocking: 1, stillWorking: 0 },
    "s-pipe": { blocking: 1, stillWorking: 0 },
    "s-amber": { blocking: 1, stillWorking: 0 },
    "s-stuck": { blocking: 1, stillWorking: 0 },
    // A turn that did not fit blocks its session until someone changes what it sends.
    "s-overflow": { blocking: 1, stillWorking: 0 },
  });
  // The ensemble gates, the halt, worktree cleanup, a system alert, and a card whose requester has gone are counted,
  // but belong to no session.
  assert.equal(figures.asks, 15);
});

test("agents' questions, workflow library approvals, Did not fit and Did not start rows are never filtered, even with every category off", () => {
  const none = Object.fromEntries(INBOX_CATEGORIES.map((category) => [category, false]));
  const fold = foldAttention({ ...everyKind(), categories: none });
  assert.deepEqual(fold.items.map((item) => item.kind), ["session_reviews", "authoring_card", "session_context", "launch_failure"]);
  assert.equal(fold.total, 4);
  assert.equal(fold.toRead, 0);
  assert.equal(INBOX_CATEGORY_OF_KIND.session_reviews, null);
});

test("with reports off, an amber session with no row besides its report keeps its Waiting on you row", () => {
  const input = base({
    sessions: [mkSession({ id: "s-amber", name: "Amber", state: "awaiting_input" })],
    reports: [mkReport({ id: "rep", sessionId: "s-amber" })],
  });
  const on = foldAttention(input);
  assert.deepEqual(on.items.map((item) => item.kind), ["session_blocked", "agent_reports"]);
  assert.equal(on.total, 1);
  assert.equal(on.toRead, 1);

  const off = foldAttention({ ...input, categories: { reports: false } });
  assert.deepEqual(off.items.map((item) => item.id), ["blocked:s-amber"]);
  assert.equal(off.total, on.total, "a report never claimed the session, so the backstop row and its count stay");
  assert.equal(off.toRead, 0);
});

// ---- boardColumnCounts ----

function blocker(): SessionBlocker {
  return {
    id: "blocker", kind: "question", reason: "Need the retention window", waitingOn: "Dana",
    resumeWhen: "Dana answers", details: null, referenceUrl: null, startedAt: 1, updatedAt: 1,
    checkedAt: null, reply: null,
  };
}

/** Every column the placement rules distinguish, with a frozen working session among them. */
function placedFleet(): Session[] {
  const frozen = { reason: "operator", phase: "frozen", since: 1, interrupted: null } as unknown as Session["pause"];
  return [
    mkSession({ id: "ask", name: "ask", state: "awaiting_input" }),
    mkSession({ id: "ask-blocked", name: "ask-blocked", state: "awaiting_input", blocker: blocker() }),
    mkSession({ id: "work", name: "work" }),
    mkSession({ id: "work-frozen", name: "work-frozen", pause: frozen }),
    mkSession({ id: "idle", name: "idle", state: "idle" }),
    mkSession({ id: "idle-blocked", name: "idle-blocked", state: "idle", blocker: blocker() }),
    mkSession({ id: "idle-blocked-2", name: "idle-blocked-2", state: "idle", blocker: blocker() }),
    mkSession({ id: "unconfirmed", name: "unconfirmed", stateConfirmed: false }),
    mkSession({ id: "gone", name: "gone", state: "exited" }),
  ];
}

for (const placement of BLOCKED_PLACEMENTS) {
  test(`boardColumnCounts matches the columns orderSessions draws with blocked sessions ${placement}`, () => {
    const sessions = placedFleet();
    const order = orderSessions(sessions, undefined, false, undefined, undefined, undefined, placement);
    const counts = boardColumnCounts(sessions, { blockedPlacement: placement });
    assert.deepEqual(Object.keys(counts).sort(), order.columns.map((column) => column.id).sort());
    for (const column of order.columns) {
      const count = counts[column.id]!;
      assert.equal(count.sessions + count.blockedLane, column.sessions.length, column.id);
      // The one lane rule the Board draws by and the counts read.
      assert.deepEqual(count, boardColumnCount(column, placement), column.id);
    }
    const drawings = Object.fromEntries(order.columns.map((column) => [column.id, blockedDrawingOf(column, placement)]));
    assert.deepEqual(drawings, {
      attention: placement === "needs-you" ? "lane" : null,
      working: null,
      idle: placement === "idle" ? "frame" : null,
      neutral: null,
      exited: null,
      ...(placement === "column" ? { blocked: null } : {}),
    }, "only the host column draws the Blocked sessions, as a lane or a frame; the Blocked column's are its cards");
    assert.equal(counts.working.sessions, 2, "a frozen session keeps its working column");
    if (placement === "needs-you") {
      assert.deepEqual(counts.attention, { sessions: 2, blockedLane: 2 }, "the lane is not the column's own count");
    } else {
      assert.equal(counts.attention.blockedLane, 0);
    }
    if (placement === "idle") {
      assert.deepEqual(counts.idle, { sessions: 3, blockedLane: 0 }, "At the top of Idle counts its blocked frame in the Idle pill");
    } else {
      assert.deepEqual(counts.idle, { sessions: 1, blockedLane: 0 }, "the blocked sessions are drawn outside Idle");
    }
    if (placement === "column") assert.deepEqual(counts.blocked, { sessions: 2, blockedLane: 0 });
    else assert.equal(counts.blocked, undefined);
  });
}

test("orderBoard hands each ordering option to the Board's order: pinned, awaiting, free by repository, stalled, held", () => {
  const sessions = [
    mkSession({ id: "a-held", name: "a-held", state: "idle", repoRoot: "/one" }),
    mkSession({ id: "b-stalled", name: "b-stalled", state: "idle", repoRoot: "/one" }),
    mkSession({ id: "c-waiting", name: "c-waiting", state: "idle", repoRoot: "/one" }),
    mkSession({ id: "d-free-one", name: "d-free-one", state: "idle", repoRoot: "/one" }),
    mkSession({ id: "e-free-two", name: "e-free-two", state: "idle", repoRoot: "/two" }),
    mkSession({ id: "f-free-one", name: "f-free-one", state: "idle", repoRoot: "/one" }),
    mkSession({ id: "g-pinned", name: "g-pinned", state: "idle", repoRoot: "/one" }),
  ];
  const idleOf = (order: ReturnType<typeof orderBoard>) => {
    const group = order.groups.find((g) => g.tone === "idle")!;
    return {
      ids: group.sessions.map((s) => s.id),
      heldFrom: group.heldFrom,
      awaiting: group.awaiting,
      stalled: group.stalled,
      repos: group.repos.map((r) => [r.repoRoot, r.startIndex, r.length]),
    };
  };

  // With no options every partition is empty and Idle is the plain name order.
  assert.deepEqual(idleOf(orderBoard(sessions)), {
    ids: ["a-held", "b-stalled", "c-waiting", "d-free-one", "e-free-two", "f-free-one", "g-pinned"],
    heldFrom: null, awaiting: null, stalled: null, repos: [],
  });

  const ordered = orderBoard(sessions, {
    held: new Set(["a-held"]),
    pinnedResidents: new Set(["g-pinned"]),
    awaiting: new Set(["c-waiting"]),
    stalls: new Map([["b-stalled", stall("b-stalled")]]),
    groupByRepo: true,
  });
  assert.deepEqual(idleOf(ordered), {
    // Pinned first, then awaiting, then the free sessions grouped by repository, then stalled, then held.
    ids: ["g-pinned", "c-waiting", "d-free-one", "f-free-one", "e-free-two", "b-stalled", "a-held"],
    heldFrom: 6,
    awaiting: { startIndex: 1, length: 1 },
    stalled: { startIndex: 5, length: 1 },
    repos: [["/one", 0, 1], ["/one", 2, 2], ["/two", 4, 1], ["/one", 6, 1]],
  });
  assert.deepEqual(
    ordered.columns.find((column) => column.id === "idle")!.sessions.map((s) => s.id),
    idleOf(ordered).ids,
    "the Idle column draws the group's order",
  );
});

test("boardColumnCounts places a pipeline session by the commission and linked run it is given", () => {
  const link = { provider: "ai-conductor" as const, repoRoot: "/repo", slug: "linked" };
  // Readiness blocked: the commission alone puts its session in Needs you.
  const blocked = commission();
  // Nothing wrong with the commission itself; its linked run reports another repository.
  const linked = commission({ id: "commission-linked", taskId: "linked-task", readiness: undefined, readinessRequired: false, linkedRun: link });
  const drifted: PipelineRun = { ...haltedRun("linked", 5), repoRoot: "/elsewhere", halt: null, group: "building" };
  const sessions = [
    mkSession({ id: "pipe-blocked", name: "pipe-blocked", task: mkTaskSummary({ id: "pipeline-task", kind: "pipeline", status: "running", pipelineCommissionId: blocked.id }) }),
    mkSession({ id: "pipe-linked", name: "pipe-linked", task: mkTaskSummary({ id: "linked-task", kind: "pipeline", status: "running", pipelineCommissionId: linked.id }) }),
  ];
  const pipelineCommissionById = new Map([[blocked.id, blocked], [linked.id, linked]]);
  const pipelineRunByKey = new Map([[pipelineRunKeyOf(link), drifted]]);

  const none = boardColumnCounts(sessions);
  assert.deepEqual([none.attention.sessions, none.working.sessions], [0, 2], "without the maps both read as working");
  const commissionsOnly = boardColumnCounts(sessions, { pipelineCommissionById });
  assert.deepEqual([commissionsOnly.attention.sessions, commissionsOnly.working.sessions], [1, 1]);
  const both = boardColumnCounts(sessions, { pipelineCommissionById, pipelineRunByKey });
  assert.deepEqual([both.attention.sessions, both.working.sessions], [2, 0], "the linked run's drift needs you too");
  const order = orderSessions(sessions, undefined, false, pipelineCommissionById, pipelineRunByKey);
  assert.deepEqual(order.columns.find((column) => column.id === "attention")!.sessions.map((s) => s.id), ["pipe-blocked", "pipe-linked"]);
});

test("an empty Board counts zero in every column, the Blocked column included when it has one", () => {
  const zero = { sessions: 0, blockedLane: 0 };
  const tones = ["attention", "working", "idle", "neutral", "exited"] as const;
  for (const placement of BLOCKED_PLACEMENTS) {
    const counts = boardColumnCounts([], { blockedPlacement: placement });
    for (const tone of tones) assert.deepEqual(counts[tone], zero, `${placement}: ${tone}`);
    if (placement === "column") assert.deepEqual(counts.blocked, zero);
    else assert.equal(counts.blocked, undefined);
  }
});

test("with no options, a blocked idle session is the Needs you lane, the shipped default placement", () => {
  assert.equal(UI_CONFIG_DEFAULTS.blockedPlacement, "needs-you");
  const counts = boardColumnCounts([mkSession({ id: "idle-blocked", name: "idle-blocked", state: "idle", blocker: blocker() })]);
  assert.deepEqual(counts.attention, { sessions: 0, blockedLane: 1 });
  assert.deepEqual(counts.idle, { sessions: 0, blockedLane: 0 });
  assert.equal(counts.blocked, undefined);
});

// ---- Browser safety ----

/** Every module `src/shared/inbox/` reaches, following relative and `@shared/` imports. */
function reachableModules(): Map<string, string[]> {
  const specifiersOf = (source: string): string[] => {
    const out: string[] = [];
    const patterns = [
      /\b(?:import|export)\s+(?:type\s+)?[^"';]*?\bfrom\s*["']([^"']+)["']/g,
      /\bimport\s*["']([^"']+)["']/g,
      /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    ];
    for (const pattern of patterns) for (const match of source.matchAll(pattern)) out.push(match[1]!);
    return out;
  };
  const seen = new Map<string, string[]>();
  const index = join(ROOT, "src/shared/inbox/index.ts");
  const queue = [
    index,
    ...["categories", "columns", "figures", "fold", "questions", "tone"].map((name) => join(ROOT, `src/shared/inbox/${name}.ts`)),
  ];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    const specifiers = specifiersOf(readFileSync(file, "utf8"));
    seen.set(file, specifiers);
    for (const specifier of specifiers) {
      if (specifier.startsWith(".")) queue.push(resolve(dirname(file), specifier));
      else if (specifier.startsWith("@shared/")) queue.push(join(ROOT, "src/shared", specifier.slice("@shared/".length)));
    }
  }
  return seen;
}

test("@shared/inbox and everything it imports reach neither a node: built-in nor React nor web code", () => {
  const builtins = new Set(builtinModules);
  const modules = reachableModules();
  assert.ok(modules.size > 7, "the scan followed imports beyond the inbox directory");
  for (const [file, specifiers] of modules) {
    const where = file.slice(ROOT.length + 1);
    assert.ok(where.startsWith("src/shared/"), `${where} is outside src/shared`);
    for (const specifier of specifiers) {
      assert.ok(!specifier.startsWith("node:") && !builtins.has(specifier.split("/")[0]!), `${where} imports ${specifier}`);
      assert.ok(!/^react(-dom)?(\/|$)/.test(specifier), `${where} imports ${specifier}`);
      assert.ok(!specifier.startsWith("@web/") && !specifier.includes("/web/"), `${where} imports ${specifier}`);
    }
  }
});

// ---- Did not start ----

test("Did not start rows appear only under the preview, one per open group, oldest first", () => {
  const tasks = [
    failedLaunch("old", 10),
    failedLaunch("new-1", 30, { title: "Rename the helper", error: "worktree add failed" }),
    failedLaunch("new-2", 40, { title: "Rename the helper", error: "worktree add failed" }),
    failedLaunch("gone", 20, { title: "Other", launchFailure: { at: 20, phase: "launch", dismissedAt: 25, reportTaskId: null, residentProfileId: null, sessionKept: false } }),
  ];
  assert.deepEqual(foldAttention(base({ tasks })).items, [], "off: the fold is exactly what it was");
  const fold = foldAttention(base({ tasks, launchFailures: true }));
  const rows = fold.items.filter((item) => item.kind === "launch_failure");
  assert.deepEqual(rows.map((item) => item.group.tasks.map((task) => task.id)), [["old"], ["new-2", "new-1"]]);
  assert.equal(rows[1]!.id, launchFailureItemId(rows[1]!.group));
});

test("a Did not start row is counted by did not start, never by to answer or to read", () => {
  const withFailure = foldAttention(everyKind());
  const without = foldAttention({ ...everyKind(), launchFailures: false });
  assert.equal(withFailure.items.length, without.items.length + 1);
  assert.equal(withFailure.total, without.total);
  assert.equal(withFailure.toRead, without.toRead);
  const figures = inboxFigures(withFailure);
  assertSplit(figures, withFailure);
  assert.deepEqual(figures.bySession, inboxFigures(without).bySession, "it claims no session");
});

test("a Did not start row is dismissed through its failure, never through the inbox dismissal store", () => {
  const input = base({ tasks: [failedLaunch("t-failed", 10)], launchFailures: true });
  const row = foldAttention(input).items[0]!;
  assert.equal(row.kind, "launch_failure");
  assert.deepEqual(attentionDismissalKeys(row), []);
  // A stored attention dismissal under its id hides nothing: only the failure's own dismissedAt does.
  assert.equal(foldAttention({ ...input, dismissed: new Map([[row.id, ""]]) }).items.length, 1);
  const dismissed = failedLaunch("t-failed", 10, {
    launchFailure: { at: 10, phase: "prepare", dismissedAt: 11, reportTaskId: null, residentProfileId: null, sessionKept: false },
  });
  assert.deepEqual(foldAttention({ ...input, tasks: [dismissed] }).items, []);
});

test("Did not start rows are listed while the inbox dismissals are unknown, and still count nothing", () => {
  const tasks = [failedLaunch("t-failed", 10)];
  assert.deepEqual(foldWhileDismissalsUnknown(undefined, []).items, []);
  const held = foldWhileDismissalsUnknown(undefined, [], undefined, { launchFailureTasks: tasks });
  assert.deepEqual(held.items.map((item) => item.kind), ["launch_failure"]);
  assert.equal(held.total, 0);
  const rules = foldWhileDismissalsUnknown(undefined, [], undefined, { inboxRules: true, launchFailureTasks: tasks });
  assert.deepEqual(rules.items.map((item) => item.kind), ["launch_failure"]);
});

test("a refused Copilot turn has its own Did not fit row, though the fleet rows leave system residents out", () => {
  const copilot = mkSession({
    id: "s-copilot", name: "Copilot", state: "idle",
    contextNotice: { kind: "turn_overflow", message: "This turn stopped: the request was too long.", at: 4 },
  });
  // The App's fleet sessions omit system residents; its live lookup keeps them.
  const fold = foldAttention(base({ sessions: [], reviewSessions: [copilot] }));
  assert.deepEqual(fold.items.map((item) => item.kind), ["session_context"]);
  assert.equal(fold.items[0]!.kind === "session_context" && fold.items[0]!.session.id, "s-copilot");
  assert.equal(fold.total, 1);
});

test("cleanup filters each material occurrence before counting one ask, across peer and answer revisions", () => {
  const state = everyKind().worktreeCleanupAttention!;
  const make = (caseId: string, occurrence = caseId.repeat(64)) => ({
    ...state.issues[0]!, id: caseId, recovery: {
      caseId, generation: caseId, occurrence, sourceId: "task:" + caseId, presence: "missing" as const,
      blocker: "archive" as const, actionability: "recover" as const, previewKnown: false,
      physical: null, repository: null, resource: caseId,
    },
  });
  const dismissed = new Map<string, string>();
  const fold = (...issues: ReturnType<typeof make>[]) => foldAttention(base({
    dismissed, worktreeCleanupAttention: { ...state, issues, capability: "inspect", resurfaceRevision: dismissed.size },
  }));
  const first = fold(make("a"), make("b"));
  assert.equal(first.total, 1);
  for (const key of attentionDismissalKeys(first.items[0]!)) dismissed.set(key.itemId, key.occurrence);
  assert.equal(dismissed.size, 2);
  assert.equal(fold(make("a")).total, 0);
  assert.equal(fold(make("b"), { ...make("a"), reason: "detail refreshed" }).total, 0);
  for (const issue of [make("a", "x".repeat(64)), make("c")]) {
    const next = fold(make("b"), issue);
    assert.equal(next.total, 1);
    const item = next.items[0]!;
    assert.ok(item.kind === "worktree_cleanup");
    assert.deepEqual(item.state.issues, [issue]);
  }
});

test("cleanup dismissed for a period stays away through any change, and only for that period", () => {
  const state = everyKind().worktreeCleanupAttention!;
  const make = (caseId: string, occurrence = caseId.repeat(64)) => ({
    ...state.issues[0]!, id: caseId, recovery: {
      caseId, generation: caseId, occurrence, sourceId: "task:" + caseId, presence: "missing" as const,
      blocker: "archive" as const, actionability: "recover" as const, previewKnown: false,
      physical: null, repository: null, resource: caseId,
    },
  });
  const NOW = 1_800_000_000_000;
  const until = NOW + 60_000;
  const listed = (hidden: string[], now: number, capability: "inspect" | undefined, ...issues: ReturnType<typeof make>[]) => {
    const item = foldAttention(base({
      now, snoozes: new Map(hidden.map(id => [id, { rule: "worktree-cleanup", until }])),
      worktreeCleanupAttention: { ...state, issues, capability },
    })).items[0];
    return item?.kind === "worktree_cleanup" ? item.state.issues.map(issue => issue.id) : null;
  };
  // The card: neither a changed worktree nor a new one brings it back before its time.
  assert.equal(listed(["worktree-cleanup"], NOW, "inspect", make("a")), null);
  assert.equal(listed(["worktree-cleanup"], until - 1, "inspect", make("a", "x".repeat(64)), make("b")), null);
  assert.deepEqual(listed(["worktree-cleanup"], until, "inspect", make("a")), ["a"]);
  // One case: the rest stay listed, and a material change does not bring it back either.
  assert.deepEqual(listed(["cleanup-case:a"], NOW, "inspect", make("a", "x".repeat(64)), make("b")), ["b"]);
  assert.equal(listed(["cleanup-case:a"], NOW, "inspect", make("a")), null);
  assert.deepEqual(listed(["cleanup-case:a"], until, "inspect", make("a"), make("b")), ["a", "b"]);
  // With the recovery preview off nothing can end one early, so none applies.
  assert.deepEqual(listed(["worktree-cleanup", "cleanup-case:a"], NOW, undefined, make("a")), ["a"]);
});
