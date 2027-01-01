import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ServerEvent, Session } from "../src/shared/types.ts";
import type { QueueManager } from "../src/server/queue.ts";
import type { TaskManager } from "../src/server/tasks.ts";
import type { WorkflowRunSummary } from "../src/shared/workflow.ts";
import { reportBucket } from "../src/shared/session.ts";
import { foldAttention, questionOccurrence, reviewDismissalId, stateDisplay } from "../src/shared/inbox/index.ts";
import { BoardView } from "../src/web/components/layouts/BoardView.tsx";
import type { SessionViewProps } from "../src/web/components/layouts/types.ts";
import type { SessionFilesController } from "../src/web/lib/sessionFiles.ts";
import { mkOriginAndClone } from "./helpers/git-fixture.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// Regression suite for Inbox-to-session question dismissal synchronization:
// dismissing a pending question in the Inbox must also clear that question's actionable
// session attention count and indicator (across live broadcasts and daemon restarts),
// while preserving the distinction between hiding and answering (leaving the review pending,
// keeping completion/workflow/call holds intact, and respecting active, reopened, and
// independent questions).

const home = tempDir("mission-inbox-session-dismissal-");
process.env.MISSION_HOME = home;

const { closeDb, loadPendingReviews, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { listAttentionDismissals } = await import("../src/server/attention-dismissals.ts");

const gitRoots: string[] = [];

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  for (const root of gitRoots) rmSync(root, { recursive: true, force: true });
});

function clearState(): void {
  const db = openDb();
  db.exec("DELETE FROM attention_dismissals");
  db.exec("DELETE FROM attention_snoozes");
  db.exec("DELETE FROM reviews");
}

function setup() {
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const events: ServerEvent[] = [];
  registry.subscribe((event) => events.push(event));
  const app = buildApp({
    registry,
    reviews,
    tasks: {} as unknown as TaskManager,
    queues: {} as unknown as QueueManager,
  });
  const postDismissals = async (items: Array<{ itemId: string; occurrence: string; basis: number }>) => {
    const res = await app.request("/api/attention/dismissals", {
      method: "POST",
      headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
      body: JSON.stringify({ items }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const addIdleSession = (id: string, name: string, repoPath?: string) => {
    const cwd = repoPath ?? `/repo/${name}`;
    registry.registerSdkSession({
      id,
      agent: "claude",
      name,
      cwd,
      repoRoot: cwd,
      gitRoot: cwd,
      agentSessionId: `agent:${id}`,
    });
    registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
    return registry.getSession(id)!;
  };
  return { app, registry, reviews, events, postDismissals, addIdleSession };
}

function dismissedMap(): Map<string, string> {
  return new Map(listAttentionDismissals().map((entry) => [entry.itemId, entry.occurrence]));
}

test("dismissing a message-mode question clears session openQuestions and attention tone while keeping the review pending", async () => {
  clearState();
  const { registry, reviews, events, postDismissals, addIdleSession } = setup();
  const id = "sdk:voice-forms-phase-5";
  addIdleSession(id, "Voice-filled forms - Phase 5");

  const question = reviews.create(
    id,
    "input",
    "Workflow recovery needed",
    "How should I recover the blocked workflow?",
    null,
    { snoozable: true, waitMode: "message" },
  );

  const before = registry.getSession(id)!;
  assert.equal(before.openQuestions, 1);
  assert.equal(before.pendingReviews, 0);
  assert.equal(reportBucket(before), "needs-you");
  assert.equal(stateDisplay(before).tone, "attention");
  assert.equal(registry.actionablePendingReviews(id).length, 1);
  assert.equal(
    foldAttention({ sessions: [before], reviews: registry.pendingReviews(), ensembles: [], dismissed: dismissedMap() }).total,
    1,
  );

  events.length = 0;
  const posted = await postDismissals([
    { itemId: reviewDismissalId(question.id), occurrence: questionOccurrence(question), basis: 0 },
  ]);
  assert.equal(posted.status, 200);

  const after = registry.getSession(id)!;
  assert.equal(after.openQuestions, 0, "dismissed question leaves session openQuestions");
  assert.equal(after.pendingReviews, 0);
  assert.equal(reportBucket(after), "idle", "stopped session is no longer amber once its only question is dismissed");
  assert.equal(stateDisplay(after).tone, "idle");
  assert.equal(registry.actionablePendingReviews(id).length, 0);
  assert.equal(
    foldAttention({ sessions: [after], reviews: registry.pendingReviews(), ensembles: [], dismissed: dismissedMap() }).total,
    0,
  );

  // Live update propagation: clients receive session_upsert with openQuestions=0 and attention_dismissals_changed.
  const sessionUpdates = events.filter(
    (e): e is Extract<ServerEvent, { type: "session_upsert" }> => e.type === "session_upsert" && e.session.id === id,
  );
  assert.equal(sessionUpdates.length, 1);
  assert.equal(sessionUpdates[0]!.session.openQuestions, 0);
  assert.equal(events.filter((e) => e.type === "attention_dismissals_changed").length, 1);

  // Distinction preserved: hidden in Inbox/session, NOT answered or approved.
  assert.equal(registry.getReview(question.id)?.status, "pending");
  assert.deepEqual(loadPendingReviews(id).map((r) => r.id), [question.id]);
  assert.equal(registry.completionHeldByQuestion(after), true, "unanswered question still holds completion/workflow resumption");
  assert.deepEqual(reviews.openAsks(id).map((r) => r.id), [question.id], "agent still sees its unanswered ask");

  // Across a daemon restart: a fresh Registry loads attention_dismissals beside pending reviews.
  const restarted = new Registry();
  restarted.registerSdkSession({
    id,
    agent: "claude",
    name: "Voice-filled forms - Phase 5",
    cwd: "/repo/Voice-filled forms - Phase 5",
    agentSessionId: `agent:${id}`,
  });
  restarted.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
  const restored = restarted.getSession(id)!;
  assert.equal(restored.openQuestions, 0, "dismissed question stays uncounted after restart");
  assert.equal(reportBucket(restored), "idle");
  assert.equal(restarted.getReview(question.id)?.status, "pending");
  assert.equal(restarted.completionHeldByQuestion(restored), true);
});

test("dismissing a call-mode question clears pendingReviews while keeping the review pending and call-held", async () => {
  clearState();
  const { registry, reviews, postDismissals, addIdleSession } = setup();
  const id = "sdk:call-mode-session";
  addIdleSession(id, "Call-mode session");

  const question = reviews.create(id, "input", "Approve deploy?", "Approve deploy?", null, { snoozable: true });
  assert.equal(registry.getSession(id)?.pendingReviews, 1);
  assert.equal(registry.hasPendingReviewCall(id), true);

  const posted = await postDismissals([
    { itemId: reviewDismissalId(question.id), occurrence: questionOccurrence(question), basis: 0 },
  ]);
  assert.equal(posted.status, 200);

  const after = registry.getSession(id)!;
  assert.equal(after.pendingReviews, 0);
  assert.equal(stateDisplay(after).tone, "idle");
  assert.equal(registry.getReview(question.id)?.status, "pending");
  assert.equal(registry.hasPendingReviewCall(id), true, "agent is still waiting inside its MCP call");
  assert.equal(registry.completionHeldByQuestion(after), true);
});

test("independent questions on the same or other sessions remain counted while dismissed ones clear", async () => {
  clearState();
  const { registry, reviews, events, postDismissals, addIdleSession } = setup();
  const sessionA = "sdk:session-a";
  const sessionB = "sdk:session-b";
  addIdleSession(sessionA, "Session A");
  addIdleSession(sessionB, "Session B");

  const q1 = reviews.create(sessionA, "input", "Question 1", "Body 1", null, { snoozable: true, waitMode: "message" });
  const q2 = reviews.create(sessionA, "input", "Question 2", "Body 2", null, { snoozable: true, waitMode: "message" });
  const qB = reviews.create(sessionB, "input", "Session B question", "Body B", null, { snoozable: true, waitMode: "message" });

  assert.equal(registry.getSession(sessionA)?.openQuestions, 2);
  assert.equal(registry.getSession(sessionB)?.openQuestions, 1);

  events.length = 0;
  await postDismissals([{ itemId: reviewDismissalId(q1.id), occurrence: questionOccurrence(q1), basis: 0 }]);
  assert.equal(registry.getSession(sessionA)?.openQuestions, 1, "independent Q2 stays counted");
  assert.equal(registry.getSession(sessionB)?.openQuestions, 1, "other session stays untouched");
  assert.equal(
    events.some((e) => e.type === "session_upsert" && e.session.id === sessionB),
    false,
    "unaffected session does not emit a spurious session_upsert",
  );
  assert.deepEqual(registry.actionablePendingReviews(sessionA).map((r) => r.id), [q2.id]);

  await postDismissals([{ itemId: reviewDismissalId(q2.id), occurrence: questionOccurrence(q2), basis: 0 }]);
  assert.equal(registry.getSession(sessionA)?.openQuestions, 0);
  assert.equal(registry.getSession(sessionB)?.openQuestions, 1);
  assert.equal(registry.getReview(qB.id)?.status, "pending");

  // A brand new independent question on Session A re-raises Session A's count to 1.
  const q3 = reviews.create(sessionA, "input", "Question 3", "Body 3", null, { snoozable: true, waitMode: "message" });
  assert.equal(registry.getSession(sessionA)?.openQuestions, 1);
  const fold = foldAttention({
    sessions: [registry.getSession(sessionA)!],
    reviews: registry.pendingReviews(sessionA),
    ensembles: [],
    dismissed: dismissedMap(),
  });
  assert.equal(fold.total, 1);
  assert.deepEqual(
    fold.items.filter((i) => i.kind === "session_reviews").flatMap((i) => i.reviews.map((r) => r.id)),
    [q3.id],
  );
});

test("reopening a dismissed question via snooze reminder restores both Inbox and session counts until dismissed again", async () => {
  clearState();
  const { registry, reviews, events, postDismissals, addIdleSession } = setup();
  const id = "sdk:reopen-session";
  addIdleSession(id, "Reopen session");

  const q = reviews.create(id, "input", "Should we rebase?", "Should we rebase?", null, {
    snoozable: true,
    waitMode: "message",
  });
  const first = await postDismissals([{ itemId: reviewDismissalId(q.id), occurrence: questionOccurrence(q), basis: 0 }]);
  assert.equal(first.status, 200);
  const firstRevision = ((first.body.accepted as Array<{ revision: number }>)[0])!.revision;
  assert.equal(registry.getSession(id)?.openQuestions, 0);

  // Snooze and wake: `remindedAt` advances `questionOccurrence`, reopening the dismissed question.
  const now = 1_800_000_000_000;
  reviews.snooze(q.id, 60_000, { mode: "judgment" }, now);
  events.length = 0;
  const woken = reviews.wake(q.id, now + 60_000)!;
  assert.equal(woken.status, "pending");
  assert.equal(woken.snooze?.remindedAt, now + 60_000);
  assert.notEqual(questionOccurrence(woken), questionOccurrence(q));
  assert.equal(registry.getSession(id)?.openQuestions, 1, "reopened question returns to session attention count");
  assert.equal(stateDisplay(registry.getSession(id)!).tone, "attention");
  assert.equal(
    events.some((e) => e.type === "session_upsert" && e.session.id === id && e.session.openQuestions === 1),
    true,
  );
  assert.equal(
    foldAttention({
      sessions: [registry.getSession(id)!],
      reviews: registry.pendingReviews(id),
      ensembles: [],
      dismissed: dismissedMap(),
    }).total,
    1,
  );

  // Dismissing the reopened occurrence clears it again.
  const second = await postDismissals([
    { itemId: reviewDismissalId(woken.id), occurrence: questionOccurrence(woken), basis: firstRevision },
  ]);
  assert.equal(second.status, 200);
  assert.equal(registry.getSession(id)?.openQuestions, 0);
});

function renderBoard(sessions: Session[], workflowRunsBySession: ReadonlyMap<string, WorkflowRunSummary[]>): string {
  const viewProps: SessionViewProps = {
    sessions,
    tasks: [],
    backlog: [],
    onEditTask: () => {},
    backlogPlan: null,
    selectedId: null,
    consoleZone: "rail",
    onConsoleZoneChange: () => {},
    onSelect: () => {},
    onCursorTo: () => {},
    onDeselect: () => {},
    detailId: null,
    onOpenReviews: () => {},
    onRequeue: () => {},
    onOpenFiles: () => {},
    onOpenFile: () => false,
    onOpenFilePath: () => {},
    fileTabRequest: null,
    conversationTabRequest: null,
    workflowsTabRequest: null,
    diffTabRequest: null,
    files: {} as SessionFilesController,
    onReset: () => {},
    onComplete: () => {},
    onKill: () => {},
    onKilled: () => {},
    resetNonces: {},
    registerEl: () => {},
    registerActions: () => {},
    registerLaunchers: () => {},
    registerFind: () => {},
    registerDetailScroll: () => {},
    registerReaderTab: () => {},
    renamingId: null,
    onRenameStart: () => {},
    onRenameClose: () => {},
    foremanMode: "dry-run",
    foremanEnabled: false,
    foremanAllowlist: [],
    inputReviewBySession: new Map<string, string>(),
    pendingReviewIds: new Set<string>(),
    reviews: [],
    workflowRunsBySession,
  };
  return renderToStaticMarkup(createElement(BoardView, viewProps));
}

test("dismissing a workflow recovery question does not unblock or conceal a separate genuinely blocked workflow on the board card", async () => {
  clearState();
  const { registry, reviews, postDismissals, addIdleSession } = setup();
  const id = "sdk:blocked-workflow-session";
  addIdleSession(id, "Voice-filled Dispatch model and effort");

  // Two distinct runs on this session: the older run referenced by the recovery question and a
  // separate genuinely blocked workflow run whose visible blocked indicator must survive dismissal.
  const recoveryRunId = "wf-run-recovery-1";
  const separateBlockedRunId = "wf-run-separate-blocked-2";
  const separateBlockedRun: WorkflowRunSummary = {
    id: separateBlockedRunId,
    bindingId: "binding-separate",
    workflowId: "wf-review",
    workflowName: "Separate Security Review",
    workflowVersion: 4,
    sessionId: id,
    noteKey: `agent:${id}`,
    status: "blocked",
    phase: "round_limit",
    round: 3,
    maxRepairRounds: 3,
    activePersonaNames: [],
    failedPersonaCount: 1,
    bypassedPersonaReview: false,
    gate: "none",
    gatePrNumber: null,
    gateHeadShort: null,
    reviewPosture: null,
    uncertainDeliveryCount: 0,
    refusedDeliveryCount: 0,
    updatedAt: 2000,
    startedAt: 1000,
  };
  registry.upsertWorkflowRun(separateBlockedRun);

  const recovery = reviews.create(
    id,
    "input",
    "Workflow blocked: choose recovery",
    `Workflow run ${recoveryRunId} is blocked.\n[workflow-recovery:${recoveryRunId}:persona:1]`,
    null,
    { snoozable: true, waitMode: "message" },
  );

  const runsBySession = new Map([[id, [separateBlockedRun]]]);
  const beforeSession = registry.getSession(id)!;
  assert.equal(beforeSession.openQuestions, 1);
  const beforeBoardHtml = renderBoard([beforeSession], runsBySession);
  assert.match(beforeBoardHtml, /1 question open/, "board tile shows open question flag before dismissal");
  assert.match(beforeBoardHtml, /Separate Security Review/, "board tile shows the separate blocked workflow");
  assert.match(beforeBoardHtml, /Workflow blocked/, "board tile shows the blocked workflow indicator before dismissal");

  const posted = await postDismissals([
    { itemId: reviewDismissalId(recovery.id), occurrence: questionOccurrence(recovery), basis: 0 },
  ]);
  assert.equal(posted.status, 200);

  const afterSession = registry.getSession(id)!;
  assert.equal(afterSession.openQuestions, 0, "question attention indicator clears");
  assert.equal(registry.getReview(recovery.id)?.status, "pending", "recovery question is not approved or resolved");
  assert.equal(registry.completionHeldByQuestion(afterSession), true, "workflow resumption remains held");

  const afterBoardHtml = renderBoard([afterSession], runsBySession);
  assert.doesNotMatch(afterBoardHtml, /1 question open/, "board tile clears the dismissed question flag");
  assert.doesNotMatch(afterBoardHtml, /waiting on your answer/, "board tile clears the amber question label");
  assert.match(afterBoardHtml, /Separate Security Review/, "separate genuinely blocked workflow stays visible on the board card");
  assert.match(afterBoardHtml, /Workflow blocked/, "blocked workflow indicator remains visible after Inbox dismissal");
  assert.equal(registry.workflowRunSummaries().find((r) => r.id === separateBlockedRunId)?.status, "blocked");
});

test("TaskManager.assign still refuses to overwrite an idle session holding an Inbox-dismissed pending question at initial, fresh-session, and shaping checks", async () => {
  clearState();
  const { TaskManager: FixtureTaskManager } = await import("./helpers/task-manager-fixture.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");

  // (1) Initial guard before reset probe.
  {
    const { registry, reviews, postDismissals, addIdleSession } = setup();
    const id = "sdk:assign-guard-initial";
    addIdleSession(id, "Assign guard initial");
    registry.upsertTask(mkTask({ id: "backlog-initial", repoRoot: "/repo/Assign guard initial", status: "backlog" }));
    const tasks = new FixtureTaskManager(registry, {
      resetWouldDestroyWork: async () => null,
      kill: async () => ({ ok: true as const }),
      mergedPublicationCoversCheckout: async () => true,
    });
    try {
      const question = reviews.create(id, "input", "Need confirmation?", "Need confirmation?", null, {
        snoozable: true,
        waitMode: "message",
      });
      assert.equal(
        (await postDismissals([{ itemId: reviewDismissalId(question.id), occurrence: questionOccurrence(question), basis: 0 }])).status,
        200,
      );
      assert.equal(registry.getSession(id)?.openQuestions, 0);
      assert.equal(reportBucket(registry.getSession(id)!), "idle");

      const assigned = await tasks.assign("backlog-initial", id);
      assert.equal(assigned.ok, false);
      assert.match(assigned.error ?? "", /review waiting on you/);
      assert.equal(registry.getTask("backlog-initial")?.status, "backlog");
    } finally {
      await tasks.stop();
    }
  }

  // (2) Late fresh-session guard (after initial check passes, before destructive reset).
  {
    clearState();
    const { root, clone } = mkOriginAndClone("mission-assign-dismissed-fresh-");
    gitRoots.push(root);
    const { registry, reviews, postDismissals, addIdleSession } = setup();
    const id = "sdk:assign-guard-fresh";
    addIdleSession(id, "Assign guard fresh", clone);
    registry.upsertTask(mkTask({ id: "backlog-fresh", repoRoot: clone, status: "backlog" }));
    let resetCalled = 0;
    let injected = 0;
    const tasks = new FixtureTaskManager(registry);
    try {
      const assigned = await tasks.assign("backlog-fresh", id, {
        confirmReset: true,
        paneReady: async () => {
          const question = reviews.create(id, "input", "Late question before reset?", "Late question?", null, {
            snoozable: true,
            waitMode: "message",
          });
          assert.equal(
            (await postDismissals([{ itemId: reviewDismissalId(question.id), occurrence: questionOccurrence(question), basis: 0 }])).status,
            200,
          );
          assert.equal(registry.getSession(id)?.openQuestions, 0);
          assert.equal(reportBucket(registry.getSession(id)!), "idle");
          return { ok: true };
        },
        reset: async () => {
          resetCalled += 1;
          return { ok: true, error: null, root: clone, cleared: true, detached: true };
        },
        inject: async () => { injected += 1; return { ok: true, pasted: false, submitVerified: true }; },
      });
      assert.equal(assigned.ok, false);
      assert.match(assigned.error ?? "", /stopped being idle/);
      assert.equal(resetCalled, 0, "fresh-session guard must stop before destructive reset");
      assert.equal(injected, 0);
      assert.equal(registry.getTask("backlog-fresh")?.status, "backlog");
    } finally {
      await tasks.stop();
    }
  }

  // (3) Late context-shaping guard (after initial and fresh-session checks pass, while shaping context).
  {
    clearState();
    const { root, clone } = mkOriginAndClone("mission-assign-dismissed-shaping-");
    gitRoots.push(root);
    const prevFlag = applyFeatureFlagIntent({ kind: "flag", id: "task-shaping", enabled: true });
    assert.equal(prevFlag.ok, true);
    const { registry, reviews, postDismissals, addIdleSession } = setup();
    const id = "sdk:assign-guard-shaping";
    addIdleSession(id, "Assign guard shaping", clone);
    registry.upsertTask(mkTask({ id: "backlog-shaping", repoRoot: clone, status: "backlog" }));
    let injected = 0;
    const tasks = new FixtureTaskManager(registry);
    try {
      const assigned = await tasks.assign("backlog-shaping", id, {
        confirmReset: true,
        reset: async () => ({
          ok: true,
          error: null,
          root: clone,
          cleared: true,
          detached: true,
        }),
        rename: async () => ({ ok: true }),
        paneReady: async () => ({ ok: true }),
        inject: async () => { injected += 1; return { ok: true, pasted: false, submitVerified: true }; },
        shapeTask: async () => {
          const question = reviews.create(id, "input", "Late question during shaping?", "Late shaping question?", null, {
            snoozable: true,
            waitMode: "message",
          });
          assert.equal(
            (await postDismissals([{ itemId: reviewDismissalId(question.id), occurrence: questionOccurrence(question), basis: 0 }])).status,
            200,
          );
          assert.equal(registry.getSession(id)?.openQuestions, 0);
          assert.equal(registry.getSession(id)?.pendingReviews, 0);
          assert.equal(reportBucket(registry.getSession(id)!), "idle");
          return {
            section: "",
            entries: [],
            recheck: () => null,
            summary: {
              state: "ok",
              at: Date.now(),
              durationMs: 1,
              entries: 0,
              bytes: 0,
              truncated: false,
              shapers: [],
            },
          };
        },
      });
      assert.equal(assigned.ok, false);
      assert.match(assigned.error ?? "", /got a review waiting on you while the task's context was being shaped/);
      assert.equal(injected, 0, "shaping guard must stop before injecting prompt");
      assert.equal(registry.getTask("backlog-shaping")?.status, "backlog");
    } finally {
      await tasks.stop();
      applyFeatureFlagIntent({ kind: "flag", id: "task-shaping", enabled: false });
    }
  }
});

test("a transient dismissal-read failure keeps cached dismissals intact and automatically reconciles newly saved dismissals once reads recover", async (t) => {
  clearState();
  const { applyFeatureFlagIntent, featureEnabled } = await import("../src/server/feature-flags/index.ts");
  const { INBOX_TITLE_BAR_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const wasInboxTitleBarEnabled = featureEnabled(INBOX_TITLE_BAR_FLAG_ID);
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled: true }).ok, true);

  const { app, registry, reviews, events, postDismissals, addIdleSession } = setup();
  const readReportCounts = async () => {
    const res = await app.request("/api/report/counts", { headers: { host: "127.0.0.1:7317" } });
    assert.equal(res.status, 200);
    return (await res.json()) as {
      needsYou: number;
      inbox?: { asks: number; blocking: number; held: boolean; needYou: number };
    };
  };
  let reportCountInvalidations = 0;
  const unsubReportCounts = registry.onReportCountsInvalidated(() => {
    reportCountInvalidations += 1;
  });
  const warns = t.mock.method(console, "warn", () => {});
  try {
    const id = "sdk:dismissal-read-recovery";
    addIdleSession(id, "Read recovery session");

    const q1 = reviews.create(id, "input", "Already dismissed question?", "Already dismissed?", null, {
      snoozable: true,
      waitMode: "message",
    });
    await postDismissals([{ itemId: reviewDismissalId(q1.id), occurrence: questionOccurrence(q1), basis: 0 }]);
    assert.equal(registry.getSession(id)?.openQuestions, 0);

    // Add a second active question, then fail registry dismissal reads right when it is dismissed.
    const q2 = reviews.create(id, "input", "Saved during transient failure?", "Transient failure?", null, {
      snoozable: true,
      waitMode: "message",
    });
    assert.equal(registry.getSession(id)?.openQuestions, 1);
    const beforeFailure = await readReportCounts();
    assert.equal(beforeFailure.needsYou, 1);
    assert.equal(beforeFailure.inbox?.asks, 1);
    assert.equal(beforeFailure.inbox?.blocking, 1);

    let failReads = true;
    let failedReads = 0;
    registry.configureInboxFigures({
      reviewDismissalsRetryMs: 15,
      readDismissals: () => {
        if (failReads) {
          failedReads += 1;
          throw new Error("database is locked");
        }
        return listAttentionDismissals();
      },
    });
    // Existing cached dismissal of q1 stays intact despite the failing read.
    assert.equal(registry.getSession(id)?.openQuestions, 1);

    events.length = 0;
    const posted = await postDismissals([
      { itemId: reviewDismissalId(q2.id), occurrence: questionOccurrence(q2), basis: 0 },
    ]);
    assert.equal(posted.status, 200);
    // While reads fail, the registry holds its previous map (q1 dismissed, q2 still counted).
    assert.equal(registry.getSession(id)?.openQuestions, 1);
    assert.ok(failedReads >= 1);
    assert.equal(registry.getReview(q2.id)?.status, "pending");

    // Observe the reported tally while reads are failing: needsYou and inbox.needYou still report
    // the stale question, and inbox.held stays true until recovery invalidates the memoized figures.
    const duringFailure = await readReportCounts();
    assert.equal(duringFailure.needsYou, 1, "reported needsYou stays stale while dismissal reads fail");
    assert.equal(duringFailure.inbox?.held, true, "reported inbox figures stay held while dismissal reads fail");
    assert.equal(duringFailure.inbox?.needYou, 1, "reported inbox needYou stays stale while dismissal reads fail");

    // Snapshot failedReads AFTER the synchronous reportCounts read above so the wait below
    // proves a scheduled timer retry ran while reads were still failing and scheduled another retry.
    const failedReadsBeforeScheduledRetry = failedReads;
    const retryFailDeadline = Date.now() + 2_000;
    while (failedReads <= failedReadsBeforeScheduledRetry && Date.now() < retryFailDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(
      failedReads > failedReadsBeforeScheduledRetry,
      "a scheduled retry must run while reads are still failing and schedule another retry",
    );
    assert.equal(registry.getSession(id)?.openQuestions, 1, "stale count stays intact until reads actually recover");
    assert.equal(registry.getReview(q2.id)?.status, "pending");

    // Restore the reader with NO second dismissal or operator action; the follow-up retry reconciles
    // session counts, broadcasts session_upsert, and invalidates report counts automatically.
    events.length = 0;
    reportCountInvalidations = 0;
    failReads = false;
    const deadline = Date.now() + 2_000;
    while ((registry.getSession(id)?.openQuestions !== 0 || reportCountInvalidations === 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(registry.getSession(id)?.openQuestions, 0, "follow-up retry cleared stale session openQuestions");
    assert.equal(reportBucket(registry.getSession(id)!), "idle");
    assert.equal(
      events.some((e) => e.type === "session_upsert" && e.session.id === id && e.session.openQuestions === 0),
      true,
      "automatic recovery broadcast session_upsert to clients",
    );
    assert.ok(reportCountInvalidations >= 1, "automatic recovery invalidated report counts");
    const recoveredCounts = await readReportCounts();
    assert.equal(recoveredCounts.needsYou, 0, "reported needsYou cleared after dismissal-read recovery");
    assert.equal(recoveredCounts.inbox?.held, false, "reported Inbox figures leave held state after recovery");
    assert.equal(recoveredCounts.inbox?.needYou, 0, "reported Inbox needYou tally excludes the newly dismissed question");
    assert.equal(recoveredCounts.inbox?.asks, 0, "reported Inbox asks tally excludes the newly dismissed question");
    assert.equal(recoveredCounts.inbox?.blocking, 0, "reported Inbox blocking tally excludes the newly dismissed question");
    assert.equal(registry.sessionsNeedingYou().has(id), false, "sessionsNeedingYou excludes the session after recovery");
    assert.equal(registry.getReview(q2.id)?.status, "pending", "review remained pending throughout recovery");
    assert.equal(registry.completionHeldByQuestion(registry.getSession(id)!), true);

    // Also prove invalidateReportCounts() runs on retry recovery even when no session count changes
    // (no session_upsert emitted), clearing a memoized held Inbox tally once reads recover.
    failReads = true;
    registry.emitAttentionDismissalsChanged();
    const heldAgain = await readReportCounts();
    assert.equal(heldAgain.inbox?.held, true, "memoized inbox figures stay held while reads fail");
    events.length = 0;
    reportCountInvalidations = 0;
    failReads = false;
    const invalidateDeadline = Date.now() + 2_000;
    while (reportCountInvalidations === 0 && Date.now() < invalidateDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(reportCountInvalidations >= 1, "retry recovery explicitly invalidates report counts even without session_upsert");
    assert.equal(events.some((e) => e.type === "session_upsert"), false, "no session_upsert was needed for this invalidation");
    const unheld = await readReportCounts();
    assert.equal(unheld.inbox?.held, false, "memoized held Inbox figures clear after explicit report-count invalidation");
    assert.equal(unheld.inbox?.asks, 0);
    assert.equal(unheld.needsYou, 0);
  } finally {
    unsubReportCounts();
    warns.mock.restore();
    applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled: wasInboxTitleBarEnabled });
  }
});
