import { ladderDetail } from "./helpers/workflow-ladder.ts";
/**
 * What is at stake: the two amber figures in the topbar must not contradict each other.
 *
 * The pulse renders `N need you` (sessions in an attention tone, App's `summarize`) beside
 * `N to answer` (the attention fold's total, which is what the inbox draws). They are
 * different UNITS of one set on purpose - how many agents are blocked, versus how many
 * replies it takes to unblock them - so one session holding three questions reads
 * `1 need you / 3 to answer` and that is correct.
 *
 * What is NOT correct, and what this file exists to prevent, is them being different SETS.
 * `1 need you / 0 to answer` is a header that says a thing is stuck and simultaneously
 * offers an empty inbox to fix it in, and it was reachable three ways before the fold grew
 * its `session_blocked` backstop:
 *
 *   - a session parked on a permission prompt, when it was not an ensemble member
 *   - a session whose `awaiting_input` came from a hook, which files no review
 *   - the sub-second window where `pendingReviews` has risen and the review row has not
 *
 * So the property is one-directional and total: EVERY session the fleet paints amber owes at
 * least one answer. Nothing here asserts equality - that would be the bug the units split was
 * introduced to avoid.
 *
 * `summarize` lives in App.tsx, which this runner cannot import (JSX, and the module reaches
 * the DOM). It is re-derived here from the same `stateDisplay` call it makes, and the last
 * test in this file scans App's source to pin that they stay the same derivation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ReviewItem, Session, SessionState } from "../src/shared/types.ts";
import { foldAttention } from "../src/web/lib/attention.ts";
import { stateDisplay } from "../src/web/lib/format.ts";
import { mkEnsembleSummary, mkMemberSession, mkSession, mkTaskSummary } from "./helpers/session-fixture.ts";
import {
  attentionDismissalKeys,
  foldWhileDismissalsUnknown,
  inboxFigures,
  stallRuleDismissalKey,
  type AttentionInput,
} from "../src/shared/inbox/index.ts";
import type { PipelineCommission } from "../src/shared/pipeline.ts";
import type { Stall } from "../src/shared/stall.ts";
import { mkReport } from "./helpers/report-fixture.ts";
import {
  NEED_YOU_HELD_SENTENCE,
  NO_NEED_YOU_GAPS,
  needYouGaps,
  needYouTooltip,
  titleBarBubbles,
} from "../src/web/lib/inbox-title-bar.ts";

/** App's `summarize`, re-derived. Pinned to the original by the source scan below. */
function needYou(sessions: Session[]): number {
  return sessions.filter((s) => stateDisplay(s).tone === "attention").length;
}

function toAnswer(sessions: Session[], reviews: ReviewItem[] = [], ensembles = []): number {
  return foldAttention({ sessions, reviews, ensembles }).total;
}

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

const DIALOG = { options: [], highlighted: 0, prompt: "Allow?" } as Session["paneDialog"];
const STATES: SessionState[] = [
  "starting",
  "idle",
  "working",
  "awaiting_input",
  "awaiting_review",
  "stopping",
  "exited",
];

test("every amber session owes at least one answer, across the whole state matrix", () => {
  // The exhaustive version of the property. Every combination of lifecycle state, review
  // presence, menu presence and state-confidence, as a one-session fleet - which is where the
  // divergences all lived, and where a future precedence change would land first.
  const failures: string[] = [];
  for (const state of STATES) {
    for (const hasReview of [false, true]) {
      for (const hasDialog of [false, true]) {
        for (const stateConfirmed of [false, true]) {
          const session = mkSession({
            id: "s-1",
            state,
            stateConfirmed,
            pendingReviews: hasReview ? 1 : 0,
            paneDialog: hasDialog ? DIALOG : null,
          });
          const reviews = hasReview ? [review({ id: "r-1", sessionId: "s-1" })] : [];
          const amber = needYou([session]);
          const owed = toAnswer([session], reviews);
          if (owed < amber) {
            failures.push(
              `state=${state} review=${hasReview} dialog=${hasDialog} confirmed=${stateConfirmed}` +
                ` -> ${amber} need you but only ${owed} to answer`,
            );
          }
        }
      }
    }
  }
  assert.deepEqual(failures, [], `the inbox cannot open empty under a count:\n${failures.join("\n")}`);
});

test("the three historical inversions are each closed", () => {
  // Named individually so a regression says WHICH one came back, rather than pointing at the
  // matrix above and leaving the reader to bisect it.

  // (a) A non-ensemble session on a permission prompt. Excluded by the old fold's
  // `s.task?.ensemble &&` filter; amber on the fleet the whole time.
  const plain = mkSession({ id: "s-plain", paneDialog: DIALOG });
  assert.equal(needYou([plain]), 1);
  assert.equal(toAnswer([plain]), 1, "a plain session's menu now earns a row");

  // (b) A hook-reported `awaiting_input` with no review filed. The Claude `Notification` and
  // Codex `PermissionRequest` translators are the only writers of this state and neither
  // creates a review, so this is the COMMON case, not an edge one.
  const hooked = mkSession({ id: "s-hook", state: "awaiting_input", activity: "Needs approval" });
  assert.equal(needYou([hooked]), 1);
  assert.equal(toAnswer([hooked]), 1, "a bare lifecycle state now earns a row");

  // (c) The SSE drift window: `session_upsert` carrying a raised `pendingReviews` lands, and
  // the `review_upsert` carrying the row itself has not yet. Two frames, two `useState` maps,
  // and a render can happen in between.
  const drifting = mkSession({ id: "s-drift", pendingReviews: 1 });
  assert.equal(needYou([drifting]), 1);
  assert.equal(toAnswer([drifting], []), 1, "the backstop covers the frame the row misses");
});

test("the units still differ, which is the whole reason there are two segments", () => {
  // Guarding the invariant must not collapse the two figures into one. A session holding
  // three questions is ONE blocked agent and THREE replies, and the segments say so.
  const asking = mkSession({ id: "s-ask", pendingReviews: 3 });
  const reviews = [
    review({ id: "r-1", sessionId: "s-ask", createdAt: 1000 }),
    review({ id: "r-2", sessionId: "s-ask", createdAt: 2000 }),
    review({ id: "r-3", sessionId: "s-ask", createdAt: 3000 }),
  ];
  assert.equal(needYou([asking]), 1);
  assert.equal(toAnswer([asking], reviews), 3);
});

test("run-level obligations raise only `to answer`, because they are not sessions", () => {
  // The legitimate one-way gap. An ensemble parked on a decision is a RUN waiting on you; no
  // session is amber for it, and inventing one would double-count the members.
  const ensembles = [
    mkEnsembleSummary({ id: "run-decide", status: "awaiting_decision" }),
    mkEnsembleSummary({ id: "run-stuck", status: "finalizing", error: "ref vanished" }),
  ];
  const fleet = [mkSession({ id: "s-busy", state: "working" })];
  assert.equal(needYou(fleet), 0);
  assert.equal(foldAttention({ sessions: fleet, reviews: [], ensembles }).total, 2);
});

test("a mixed fleet holds the invariant with every population at once", () => {
  const sessions = [
    mkSession({ id: "s-quiet", state: "idle" }),
    mkSession({ id: "s-busy", state: "working" }),
    mkSession({ id: "s-hook", state: "awaiting_input", activity: "Needs approval: Bash" }),
    mkSession({ id: "s-menu", name: "Menu", paneDialog: DIALOG }),
    mkSession({ id: "s-ask", name: "Asking", pendingReviews: 2 }),
    mkMemberSession({ id: "s-member", paneDialog: DIALOG, link: { ordinal: 2 } }),
    // Settling: counted by neither, which is the other half of making the sets agree.
    mkSession({ id: "s-gone", state: "exited", pendingReviews: 1 }),
    mkSession({ id: "s-drain", state: "stopping", pendingReviews: 1 }),
  ];
  const reviews = [
    review({ id: "r-1", sessionId: "s-ask", createdAt: 1000 }),
    review({ id: "r-2", sessionId: "s-ask", createdAt: 2000 }),
    review({ id: "r-gone", sessionId: "s-gone" }),
    review({ id: "r-drain", sessionId: "s-drain" }),
  ];
  const ensembles = [mkEnsembleSummary({ id: "run-decide", status: "awaiting_decision" })];

  // amber: s-hook, s-menu, s-ask, s-member. Not s-gone (exited) or s-drain (stopping).
  assert.equal(needYou(sessions), 4);
  const result = foldAttention({ sessions, reviews, ensembles });
  // 1 decision + 2 questions from s-ask + 2 menus + 1 blocked = 6.
  assert.equal(result.total, 6);
  assert.ok(result.total >= needYou(sessions));
  assert.deepEqual(
    result.items.map((i) => i.id),
    [
      "ensemble-decision:run-decide",
      "reviews:s-ask",
      // "Menu" sorts before "run-1 candidate 2" - the dialogs order by name, then id.
      "dialog:s-menu",
      "dialog:s-member",
      "blocked:s-hook",
    ],
    "sections never interleave, and the settling sessions contribute nothing",
  );
});

test("App's `summarize` is still the derivation this file re-implements", () => {
  // The one seam. If App stops counting `stateDisplay(...).tone === "attention"`, every
  // assertion above is measuring something the topbar no longer renders.
  const app = readFileSync(fileURLToPath(new URL("../src/web/App.tsx", import.meta.url)), "utf8");
  const summarize = app.slice(app.indexOf("function summarize("));
  assert.ok(summarize, "summarize has been renamed or removed");
  assert.match(summarize, /const tone = stateDisplay\(s\)\.tone;/);
  assert.match(summarize, /if \(tone === "attention"\) attention\+\+;/);
  // And the fold is what feeds the segment beside it.
  assert.match(app, /inbox=\{attention\.total\}/);
});

// ---- Under the `inbox-title-bar` flag ----
//
// One rule, stated in counted amber actions: `asks >=` the number of Needs you sessions (the
// Board's own column count) holding at least one counted action. A counted action is a row the
// amber badge counts, so never a report, a snoozed item, a dismissed item or a row in a category
// that is off. Both rules hold over a fold that read the dismissals; a held fold promises neither.

const NOW = 1_800_000_000_000;

function stuck(sessionId: string): Stall {
  return {
    sessionId,
    kind: "silent-working",
    forMs: 12 * 60_000,
    reason: "working 12m with no activity",
    facts: { kind: "silent-working", activity: null, quietSince: 0 },
    fingerprint: '{"kind":"silent-working"}',
  };
}

function blockedCommission(): PipelineCommission {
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
  } as PipelineCommission;
}

/** The preview's figures and bubbles for one fleet, read the way App reads them. */
function preview(input: Omit<AttentionInput, "inboxRules" | "now">, snoozedSessionIds: ReadonlySet<string> = new Set()) {
  const full: AttentionInput = { ...input, inboxRules: true, now: NOW };
  const fold = foldAttention(full);
  const figures = inboxFigures(fold);
  const commissions = new Map((input.pipelineCommissions ?? []).map((c) => [c.id, c]));
  const bubbles = titleBarBubbles(input.sessions, { pipelineCommissionById: commissions });
  const counted = bubbles.needYouIds.filter((id) => figures.bySession.has(id)).length;
  const gaps = needYouGaps(bubbles.needYouIds, figures.bySession, () => foldAttention({ ...full, categories: undefined }), snoozedSessionIds);
  return { fold, figures, bubbles, counted, gaps, tip: needYouTooltip({ needYou: bubbles.needYou, filtered: false, held: false, gaps }) };
}

const asking = () => mkSession({ id: "s-ask", name: "ask", state: "awaiting_input", pendingReviews: 1 });
const parked = () => mkSession({ id: "s-menu", name: "menu", state: "awaiting_input", paneDialog: DIALOG });
const amberStuck = () => mkSession({ id: "s-stuck", name: "stuck", state: "awaiting_input", activity: "Needs approval: Bash" });
const reporter = () => mkSession({ id: "s-report", name: "report", state: "awaiting_input", activity: "Waiting on you" });
const pipelineSession = () => mkSession({
  id: "s-pipe", name: "pipe", state: "working",
  task: mkTaskSummary({ id: "pipeline-task", kind: "pipeline", status: "running", pipelineCommissionId: "commission-1" }),
});

const question = review({ id: "q-1", sessionId: "s-ask" });

test("preview: asks is at least the Needs you sessions holding a counted action, in every configuration", () => {
  const snoozes = new Map([["stuck:s-stuck", { rule: "silent-working", until: NOW + 60_000 }]]) as AttentionInput["snoozes"];
  const questionDismissed = new Map(
    attentionDismissalKeys({ kind: "session_reviews", id: "reviews:s-ask", session: asking(), reviews: [question], context: null, residentPaused: false })
      .map((key) => [key.itemId, key.occurrence]),
  );
  const ruleDismissed = stallRuleDismissalKey("s-stuck", "silent-working");
  const configurations: Record<string, { input: Omit<AttentionInput, "inboxRules" | "now">; snoozed?: Set<string> }> = {
    "every category on": {
      input: { sessions: [asking(), parked(), reporter()], reviews: [question], ensembles: [], reports: [mkReport({ id: "r-1", sessionId: "s-report" })] },
    },
    "a category off": {
      input: { sessions: [asking(), parked()], reviews: [question], ensembles: [], categories: { parkedMenus: false } },
    },
    "a snoozed Stuck row": {
      input: { sessions: [asking(), amberStuck()], reviews: [question], ensembles: [], stalls: [stuck("s-stuck")], snoozes, dismissed: new Map() },
    },
    "a dismissed question and a rule-dismissed Stuck row": {
      input: {
        sessions: [asking(), amberStuck()], reviews: [question], ensembles: [], stalls: [stuck("s-stuck")],
        dismissed: new Map([...questionDismissed, [ruleDismissed.itemId, ruleDismissed.occurrence]]),
      },
    },
    "an unread report on a Needs you session": {
      input: { sessions: [reporter()], reviews: [], ensembles: [], reports: [mkReport({ id: "r-1", sessionId: "s-report" })] },
    },
    "Reports off": {
      input: { sessions: [reporter()], reviews: [], ensembles: [], reports: [mkReport({ id: "r-1", sessionId: "s-report" })], categories: { reports: false } },
    },
  };
  for (const [name, { input, snoozed }] of Object.entries(configurations)) {
    const { figures, counted, bubbles } = preview(input, snoozed);
    assert.ok(figures.asks >= counted, `${name}: asks ${figures.asks} < counted Needs you sessions ${counted}`);
    assert.ok(bubbles.needYou >= counted, name);
    assert.equal(figures.blocking + figures.stillWorking, figures.asks, name);
  }
});

test("preview: with every category on and nothing snoozed or dismissed, asks >= need you, a pipeline session included", () => {
  const fleets: Record<string, Omit<AttentionInput, "inboxRules" | "now">> = {
    "a question, a menu and a backstop session": {
      sessions: [asking(), parked(), reporter()], reviews: [question], ensembles: [],
      reports: [mkReport({ id: "r-1", sessionId: "s-report" })],
    },
    "a pipeline commission waiting on you": {
      sessions: [pipelineSession()], reviews: [], ensembles: [],
      pipelineCommissions: [blockedCommission()],
    },
  };
  for (const [name, input] of Object.entries(fleets)) {
    const { figures, bubbles } = preview(input);
    assert.ok(bubbles.needYou > 0, `${name}: nothing in Needs you, so the case proves nothing`);
    assert.ok(figures.asks >= bubbles.needYou, `${name}: asks ${figures.asks} < need you ${bubbles.needYou}`);
  }
  // The pipeline session's own action is its lifecycle row, which the badge now counts.
  const pipeline = preview(fleets["a pipeline commission waiting on you"]!);
  assert.deepEqual(pipeline.fold.items.map((item) => item.kind), ["pipeline_commission"]);
  assert.equal(pipeline.figures.asks, 1);
});

test("preview: the need you tooltip names each cause of a gap, and never a report", () => {
  // A category off: the session's only row is its menu.
  const off = preview({ sessions: [parked()], reviews: [], ensembles: [], categories: { parkedMenus: false } });
  assert.equal(off.figures.asks, 0);
  assert.equal(off.bubbles.needYou, 1);
  assert.deepEqual([...off.gaps.categories], [["parkedMenus", 1]]);
  assert.equal(off.tip, "1 session in Needs you across the whole fleet. 1 is parked on a menu, which your Inbox categories leave out. Open the inbox");

  // Pipelines off, worded as the plan names it.
  const pipelines = preview({
    sessions: [pipelineSession()], reviews: [], ensembles: [],
    pipelineCommissions: [blockedCommission()], categories: { pipelines: false },
  });
  assert.match(pipelines.tip, /1 is waiting on a pipeline, which your Inbox categories leave out/);

  // Only a snoozed item.
  const snoozes = new Map([["stuck:s-stuck", { rule: "silent-working", until: NOW + 60_000 }]]) as AttentionInput["snoozes"];
  const snoozed = preview({ sessions: [amberStuck()], reviews: [], ensembles: [], stalls: [stuck("s-stuck")], snoozes });
  assert.equal(snoozed.figures.asks, 0);
  assert.equal(snoozed.tip, "1 session in Needs you across the whole fleet. 1 has only a snoozed item. Open the inbox");

  // A snoozed question names the same cause.
  const snoozedQuestion = preview({ sessions: [amberStuck()], reviews: [], ensembles: [], stalls: [stuck("s-stuck")], snoozes }, new Set(["s-stuck"]));
  assert.match(snoozedQuestion.tip, /1 has only a snoozed item/);

  // Only a dismissed item.
  const rule = stallRuleDismissalKey("s-stuck", "silent-working");
  const dismissed = preview({
    sessions: [amberStuck()], reviews: [], ensembles: [], stalls: [stuck("s-stuck")],
    dismissed: new Map([[rule.itemId, rule.occurrence]]),
  });
  assert.equal(dismissed.figures.asks, 0);
  assert.equal(dismissed.tip, "1 session in Needs you across the whole fleet. 1 has only a dismissed item. Open the inbox");

  // A report is never a cause: Reports off leaves the session's Waiting on you row and action.
  const reports = preview({
    sessions: [reporter()], reviews: [], ensembles: [],
    reports: [mkReport({ id: "r-1", sessionId: "s-report" })], categories: { reports: false },
  });
  assert.equal(reports.figures.asks, 1);
  assert.equal(reports.figures.unreadReports, 0);
  assert.equal(reports.gaps, NO_NEED_YOU_GAPS);
  assert.equal(reports.tip, "1 session in Needs you across the whole fleet. Open the inbox");
  assert.doesNotMatch(reports.tip, /report/);

  // A Board search adds that the Board is filtered, and nothing else changes.
  assert.equal(
    needYouTooltip({ needYou: 2, filtered: true, held: false, gaps: NO_NEED_YOU_GAPS }),
    "2 sessions in Needs you across the whole fleet (the Board is filtered). Open the inbox",
  );
});

test("preview: while held, asks is the held fold's control requests and the tooltip names only the hold", () => {
  // A Needs you session holding a pending question, and a control request on another session.
  const controller = mkSession({
    id: "s-ctl", name: "controller", state: "working",
    sessionControlRequest: { id: "ctl-1", reason: "Help another session", requestedAt: 1 },
  });
  const sessions = [asking(), controller];
  const held = foldWhileDismissalsUnknown([], sessions, undefined, { inboxRules: true });
  const figures = inboxFigures(held);
  assert.equal(figures.asks, 1, "the control request alone");
  const bubbles = titleBarBubbles(sessions);
  assert.ok(bubbles.needYouIds.includes("s-ask"), "the question's session still counts in need you");
  const tip = needYouTooltip({ needYou: bubbles.needYou, filtered: false, held: true, gaps: NO_NEED_YOU_GAPS });
  assert.equal(tip, `1 session in Needs you across the whole fleet. ${NEED_YOU_HELD_SENTENCE}. Open the inbox`);
  assert.doesNotMatch(tip, /snoozed|dismissed|categories/);

  // The question alone: a held asks of 0, against 1 over known dismissals.
  assert.equal(inboxFigures(foldWhileDismissalsUnknown([], [asking()], undefined, { inboxRules: true })).asks, 0);
  assert.equal(inboxFigures(foldAttention({ sessions: [asking()], reviews: [question], ensembles: [], inboxRules: true })).asks, 1);
});


test("one ask per workflow, including two repositories on one amber session, with no backstop", async () => {
  const { workflowNeedYou } = await import("../src/shared/inbox/figures.ts");
  const { workflowSnoozeId } = await import("../src/shared/inbox/fold.ts");
  const session = mkSession({ state: "awaiting_input" });
  const run = (id: string, need: "stall" | "owed" | "failed" | "hard", since: number) => ({
    ...ladderDetail("changes").summary, id, sessionId: session.id,
    attention: { need, since, cause: "Stopped", stopKey: id + ":stop" },
  });
  const first = run("a", "hard", 3);
  const input = { sessions: [session], reviews: [], ensembles: [], inboxRules: true,
    workflowRuns: [first, run("b", "stall", 1), run("c", "failed", 4), run("d", "owed", 2), first] };
  const fold = foldAttention(input);
  assert.deepEqual(fold.items.map(item => item.id), ["d", "a", "c", "b"].map(id => "workflow-run:" + id));
  assert.equal(fold.total, 4);
  assert.equal(workflowNeedYou(fold, [session.id]), fold.total);
  assert.equal(inboxFigures(fold).bySession.get(session.id)?.blocking, 4);
  assert.equal(foldAttention({ ...input, categories: { workflowRuns: false } }).total, 0);
  const itemId = "workflow-run:a";
  assert.deepEqual(attentionDismissalKeys(fold.items[1]!), [{ itemId, occurrence: "a:stop" }]);
  assert.equal(foldAttention({ ...input, dismissed: new Map([[itemId, "a:stop"]]) }).total, 3);
  assert.equal(foldAttention({ ...input, dismissed: new Map([[itemId, "a:old"]]) }).total, 4);
  const snoozes = new Map([[workflowSnoozeId("a", "a:stop"), { rule: "workflow-run", until: 10 }]]);
  const later = foldAttention({ ...input, snoozes, now: 5 });
  assert.equal(later.total, 3);
  assert.equal(inboxFigures(later).snoozed, 1);
  assert.equal(later.snoozedWorkflowRuns?.[0]?.run.id, "a");
  assert.equal(foldAttention({ ...input, snoozes, now: 10 }).total, 4);
  first.attention.stopKey = "a:new";
  assert.equal(foldAttention({ ...input, snoozes, now: 5 }).total, 4);
  assert.equal(foldAttention({ ...input, sessions: [] }).total, 0);
});
