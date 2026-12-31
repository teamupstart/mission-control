/**
 * The unified split inbox: which entries the list holds, in what
 * order and under which tab, and which entry opens when the selected one is settled and leaves.
 * The browser behaviour (selecting, moving on, the narrow layout) is `e2e/specs/inbox-split.spec.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReviewItem } from "../src/shared/types.ts";
import { foldAttention } from "../src/web/lib/attention.ts";
import {
  entryReport,
  entriesForTab,
  inboxSplitEntries,
  inboxSplitTabCounts,
  initialQuestionFocusId,
  initialSplitKey,
  inboxStepDelta,
  type InboxStepKeyEvent,
  entryHoldsReport,
  nextSplitSelection,
  reportSyncKey,
  reportToToggle,
  stepKey,
  successorKey,
  type SplitSelection,
} from "../src/web/lib/inbox-split.ts";
import { ladderDetail } from "./helpers/workflow-ladder.ts";
import { mkReport, mkReportControls } from "./helpers/report-fixture.ts";
import { mkEnsembleSummary, mkSession, mkTask } from "./helpers/session-fixture.ts";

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

function busyFold() {
  const asking = mkSession({ id: "s-ask", name: "Asking" });
  return foldAttention({
    sessions: [asking],
    reviews: [
      review({ id: "q-1", sessionId: "s-ask", title: "Which linter?" }),
      review({ id: "q-2", sessionId: "s-ask", title: "Approve the plan?", createdAt: 2000 }),
    ],
    ensembles: [
      mkEnsembleSummary({ id: "run-decide", status: "awaiting_decision" }),
      mkEnsembleSummary({ id: "run-stuck", status: "finalizing", error: "ref vanished" }),
    ],
    reports: [
      mkReport({ id: "r-1", title: "Audit done" }),
      mkReport({ id: "r-3", title: "Flake rate up", version: 2, rootId: "r-2" }),
    ],
  });
}

test("each question and each report is its own entry, narrowed to itself, in list order", () => {
  const entries = inboxSplitEntries(busyFold(), [], null);
  assert.deepEqual(entries.map((entry) => entry.key), [
    "review:q-1",
    "review:q-2",
    "ensemble-decision:run-decide",
    "finalization:run-stuck",
    "report:r-1",
    "report:r-2",
  ]);
  assert.deepEqual(entries.map((entry) => entry.group), ["answer", "answer", "elsewhere", "elsewhere", "read", "read"]);
  const first = entries[0]!;
  assert.equal(first.type, "item");
  if (first.type !== "item" || first.item.kind !== "session_reviews") throw new Error("expected a question");
  // Narrowed: the pane draws one question, and the row's Dismiss dismisses only that one.
  assert.deepEqual(first.item.reviews.map((r) => r.id), ["q-1"]);
  assert.equal(first.position, "1 of 2");
  assert.equal(first.title, "Which linter?");
  assert.deepEqual(entries.slice(2, 4).map((entry) => entry.type === "item" && entry.item.kind), ["ensemble_decision", "parked_finalization"]);
  assert.equal(entries[3]!.title, "ref vanished");
  // A report is keyed by its chain, so a replacement keeps its place and its selection.
  const replaced = entries[5]!;
  assert.equal(replaced.type === "item" && replaced.unread, true);
  assert.equal(replaced.title, "Flake rate up");
});

test("Snoozed interleaves workflow and Stuck reminders by return time and retains their subjects", () => {
  const session = mkSession({ id: "shared", state: "idle" });
  const run = { ...ladderDetail("changes").summary, sessionId: session.id, id: "one",
    attention: { need: "owed" as const, since: 2, cause: "Resubmit", stopKey: "one:stop" } };
  const fold = foldAttention({
    sessions: [session], reviews: [], ensembles: [], inboxRules: true, now: 5,
    workflowRuns: [run],
    stalls: [{ kind: "silent-working", reason: "Silent", sessionId: session.id, since: 1, forMs: 4 }],
    snoozes: new Map([
      ["stuck:shared", { rule: "silent-working", until: 20 }],
      ["workflow-run:one:one:stop", { rule: "workflow-run", until: 10 }],
    ]),
  });
  const entries = entriesForTab(inboxSplitEntries(fold, [], null), "snoozed");
  assert.deepEqual(entries.map(entry => {
    assert.equal(entry.type, "snoozedReminder");
    assert.notEqual(entry.reminder.kind, "system_alert");
    return [entry.reminder.kind, entry.title, entry.at, "session" in entry.reminder && entry.reminder.session.id];
  }), [
    ["workflow_run", run.workflowName, 2, session.id],
    ["session_stuck", "Silent while working", 1, session.id],
  ]);
});

test("tabs filter by what is owed, what is to read and what is snoozed, and count without the pinned report", () => {
  const snoozedSession = mkSession({ id: "s-snooze", name: "Snoozer" });
  const pinned = mkReport({ id: "r-9", title: "From a notification", readAt: 5 });
  const entries = inboxSplitEntries(busyFold(), [{ review: review({ id: "q-z", sessionId: "s-snooze" }), session: snoozedSession }], pinned);
  assert.equal(entries[0]!.key, "pinned:r-9");
  assert.equal(entries.at(-1)!.key, "snoozed:q-z");
  assert.deepEqual(inboxSplitTabCounts(entries), { all: 7, answer: 4, read: 2, snoozed: 1 });
  assert.deepEqual(entriesForTab(entries, "read").map((entry) => entry.key), ["pinned:r-9", "report:r-1", "report:r-2"]);
  assert.deepEqual(entriesForTab(entries, "snoozed").map((entry) => entry.key), ["snoozed:q-z"]);
  assert.equal(entriesForTab(entries, "answer").some((entry) => entry.group === "read"), false);
});

test("a settled entry hands the selection to the one after it, wraps to the top after the last, else nothing", () => {
  const before = ["a", "b", "c", "d"];
  assert.equal(successorKey(before, "b", ["a", "c", "d"]), "c");
  assert.equal(successorKey(before, "b", ["a", "d"]), "d");
  // The last row wraps to the top of the list, not to the row before it.
  assert.equal(successorKey(before, "d", ["a", "b", "c"]), "a");
  assert.equal(successorKey(before, "c", ["a", "b"]), "a");
  // A row that arrived above while the last one was open is the top now.
  assert.equal(successorKey(before, "d", ["z", "a", "b", "c"]), "z");
  assert.equal(successorKey(before, "a", []), null);
  assert.equal(successorKey(before, "x", ["c"]), "c");
});

test("a settled row moves on within the tab, wraps to its top, moves to All when the tab empties, and is emptied only with nothing left", () => {
  const all = inboxSplitEntries(busyFold(), [], null);
  const keys = (list: readonly { key: string }[]) => list.map((entry) => entry.key);
  const without = (...gone: string[]) => all.filter((entry) => !gone.includes(entry.key));
  const state = (selected: string): SplitSelection => ({ selected, seenOpenReportId: null });

  // The next row below, on All.
  const next = nextSplitSelection(state("review:q-2"), without("review:q-2"), without("review:q-2"), keys(all), null);
  assert.deepEqual([next?.selection.selected, next?.movedOn, next?.showAll, next?.emptied], ["ensemble-decision:run-decide", true, false, false]);
  // The last row on All wraps to the top, reports included in what is left.
  const wrapped = nextSplitSelection(state("report:r-2"), without("report:r-2"), without("report:r-2"), keys(all), null);
  assert.deepEqual([wrapped?.selection.selected, wrapped?.movedOn, wrapped?.emptied], ["review:q-1", true, false]);

  // On To answer, the last row the tab lists wraps to that tab's top, not to a report.
  const answer = entriesForTab(all, "answer");
  const left = without("finalization:run-stuck");
  const tabWrap = nextSplitSelection(state("finalization:run-stuck"), entriesForTab(left, "answer"), left, keys(answer), null);
  assert.deepEqual([tabWrap?.selection.selected, tabWrap?.showAll], ["review:q-1", false]);

  // The last thing to answer, with reports left: the inbox moves on to a report on All.
  const reportsOnly = without("review:q-1", "review:q-2", "ensemble-decision:run-decide", "finalization:run-stuck");
  const toReport = nextSplitSelection(state("review:q-1"), entriesForTab(reportsOnly, "answer"), reportsOnly, ["review:q-1"], null);
  assert.deepEqual([toReport?.selection.selected, toReport?.movedOn, toReport?.showAll, toReport?.emptied], ["report:r-1", true, true, false]);

  // Nothing at all left: no selection, and the view may close.
  const none = nextSplitSelection(state("report:r-2"), [], [], ["report:r-2"], null);
  assert.deepEqual([none?.selection.selected, none?.movedOn, none?.emptied], [null, false, true]);
});

test("stepping holds at either end, and the first entry opens when nothing is selected", () => {
  const order = ["a", "b", "c"];
  assert.equal(stepKey(order, "b", 1), "c");
  assert.equal(stepKey(order, "c", 1), "c");
  assert.equal(stepKey(order, "a", -1), "a");
  assert.equal(stepKey(order, null, 1), "a");
  assert.equal(stepKey([], null, 1), null);
});

test("the first entry to open is a notification's report, then the focused session's question, then the open report", () => {
  const entries = inboxSplitEntries(busyFold(), [], null);
  assert.equal(initialSplitKey(entries, null, null), "review:q-1");
  assert.equal(initialSplitKey(entries, null, "r-3"), "report:r-2");
  assert.equal(initialSplitKey(entries, "s-ask", "r-3"), "review:q-1");
  const pinned = inboxSplitEntries(busyFold(), [], mkReport({ id: "r-9" }));
  assert.equal(initialSplitKey(pinned, "s-ask", null), "pinned:r-9");
});

// ---- the `inbox-title-bar` flag's session-targeted open ----

/** A session holding a question and a plan form, another holding only a control request, and a report. */
function targetedFold(over: { reports?: boolean } = {}) {
  const asking = mkSession({ id: "s-ask", name: "Asking" });
  const controller = mkSession({
    id: "s-ctl",
    name: "Controller",
    sessionControlRequest: { id: "ctl-1", reason: "Help another session", requestedAt: 5 },
  });
  return foldAttention({
    sessions: [asking, controller],
    reviews: [
      review({ id: "q-1", sessionId: "s-ask", title: "Which linter?" }),
      review({ id: "f-1", sessionId: "s-ask", kind: "plan-decisions", title: "Approve the plan?", createdAt: 2000 }),
    ],
    ensembles: [],
    ...(over.reports === false ? {} : { reports: [mkReport({ id: "r-1", sessionId: "s-quiet", title: "Audit done" })] }),
  });
}

test("a session-targeted open selects the asked-for review's own row, not the session's first question", () => {
  const entries = inboxSplitEntries(targetedFold(), [], null);
  assert.deepEqual(entries.map((entry) => entry.key), ["review:q-1", "review:f-1", "control-request:ctl-1", "report:r-1"]);
  assert.equal(initialSplitKey(entries, "s-ask", null, { focusReviewId: "f-1", sessionTargeted: true }), "review:f-1");
  // An Answer for a question no longer listed falls back to the session's first pending item.
  assert.equal(initialSplitKey(entries, "s-ask", null, { focusReviewId: "q-gone", sessionTargeted: true }), "review:q-1");
});

test("a session-targeted open selects the session's first pending item of any kind, even below another session's row", () => {
  const entries = inboxSplitEntries(targetedFold(), [], null);
  // The control request is the session's only ask, listed below the other session's questions.
  assert.equal(initialSplitKey(entries, "s-ctl", null, { sessionTargeted: true }), "control-request:ctl-1");
  // Untargeted, the same focus finds no question of the session's and takes the top row.
  assert.equal(initialSplitKey(entries, "s-ctl", null), "review:q-1");
});

test("a session-targeted open on a session with nothing pending takes the top row, never the open report", () => {
  const entries = inboxSplitEntries(targetedFold(), [], null);
  const targeted = initialSplitKey(entries, "s-quiet", "r-1", { focusReviewId: "q-answered", sessionTargeted: true });
  assert.equal(targeted, "review:q-1");
  // The same entries opened untargeted keep today's order: the open report's row before the top.
  assert.equal(initialSplitKey(entries, "s-quiet", "r-1"), "report:r-1");
  assert.equal(initialSplitKey(entries, null, "r-1"), "report:r-1");
});

test("a session-targeted open selects the open report when it is the only row, through the top-row rung", () => {
  const onlyReport = foldAttention({
    sessions: [mkSession({ id: "s-quiet" })],
    reviews: [],
    ensembles: [],
    reports: [mkReport({ id: "r-1", sessionId: "s-quiet" })],
  });
  const entries = inboxSplitEntries(onlyReport, [], null);
  assert.deepEqual(entries.map((entry) => entry.key), ["report:r-1"]);
  assert.equal(initialSplitKey(entries, "s-quiet", "r-1", { focusReviewId: "q-answered", sessionTargeted: true }), "report:r-1");
  // Nothing listed at all selects nothing.
  assert.equal(initialSplitKey([], "s-quiet", null, { sessionTargeted: true }), null);
});

test("a report-driven or untargeted open keeps today's order: the pinned report, then the open report, then the top", () => {
  const pinned = inboxSplitEntries(targetedFold(), [], mkReport({ id: "r-9" }));
  assert.equal(initialSplitKey(pinned, null, "r-1"), "pinned:r-9");
  const entries = inboxSplitEntries(targetedFold(), [], null);
  assert.equal(initialSplitKey(entries, null, "r-1"), "report:r-1");
  assert.equal(initialSplitKey(entries, null, null), "review:q-1");
  // `e` passes its session: that session's first question still leads the open report.
  assert.equal(initialSplitKey(entries, "s-ask", "r-1"), "review:q-1");
});

test("no question heading takes focus on open under the preview; with it off, the focused session's first question does", () => {
  const fold = targetedFold();
  for (const focus of ["s-ask", "s-ctl", "s-quiet", null]) {
    assert.equal(initialQuestionFocusId(fold, focus, true), undefined, `heading focused for ${focus}`);
  }
  assert.equal(initialQuestionFocusId(fold, "s-ask", false), "q-1");
  assert.equal(initialQuestionFocusId(fold, "s-ctl", false), undefined);
  assert.equal(initialQuestionFocusId(fold, null, false), undefined);
});

test("the inbox draws the tabs, the list and the selected entry's own card", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  const html = renderToStaticMarkup(
    withOverlayHost(createElement(AttentionInbox, {
      fold: busyFold(),
      onClose: () => {},
      onDismiss: async () => null,
      onOpenEnsemble: () => {},
      onOpenSession: () => {},
      reports: mkReportControls(null).controls,
    })),
  );
  assert.match(html, /class="modal attention-inbox is-split"/);
  assert.match(html, /role="tablist" aria-label="Inbox filter"/);
  for (const label of ["All", "To answer", "To read", "Snoozed"]) assert.match(html, new RegExp(`role="tab"[^>]*>${label}<`));
  assert.match(html, /role="listbox" aria-label="Inbox items"/);
  assert.equal([...html.matchAll(/role="option"/g)].length, 6);
  assert.match(html, /role="option" aria-selected="true"[^>]*data-entry-key="review:q-1"/);
  assert.match(html, /aria-label="Opens elsewhere"/);
  const paneAt = html.indexOf('aria-label="Selected item"');
  assert.ok(paneAt >= 0, "the detail pane is drawn");
  const pane = html.slice(paneAt);
  // The list rows print titles only, so the question's body can only come from its card in the pane.
  assert.doesNotMatch(html.slice(0, paneAt), /Which parser should I use\?/);
  assert.match(pane, /Which parser should I use\?/);
  assert.equal([...pane.matchAll(/<section class="review review-input"/g)].length, 1, "one question card, the selected one");
  assert.match(pane, /Up next/);
});

/** The inbox drawn, and the markup of its detail pane alone. */
async function drawSplit(fold: ReturnType<typeof foldAttention>) {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  const html = renderToStaticMarkup(
    withOverlayHost(createElement(AttentionInbox, {
      fold,
      onClose: () => {},
      onDismiss: async () => null,
      onOpenEnsemble: () => {},
      onOpenSession: () => {},
      reports: mkReportControls(null).controls,
    })),
  );
  const at = html.indexOf('aria-label="Selected item"');
  return { html, pane: at < 0 ? "" : html.slice(at) };
}

test("a row that opens elsewhere is never an empty pane: it says what is waiting and offers the button that goes there", async () => {
  const waiting = mkSession({ id: "s-wait", name: "Waiter", state: "awaiting_input", activity: "Needs approval: Bash" });
  const cases = [
    {
      name: "decision",
      fold: foldAttention({ sessions: [], reviews: [], ensembles: [mkEnsembleSummary({ id: "run-decide", status: "awaiting_decision" })] }),
      says: /Every candidate has settled/,
      button: />Open dossier</,
    },
    {
      name: "stuck finalization",
      fold: foldAttention({ sessions: [], reviews: [], ensembles: [mkEnsembleSummary({ id: "run-stuck", status: "finalizing", error: "ref vanished" })] }),
      says: /ref vanished/,
      button: />Open run</,
    },
    {
      name: "waiting on you",
      fold: foldAttention({ sessions: [waiting], reviews: [], ensembles: [] }),
      says: /Waiting on you: Needs approval: Bash/,
      button: />Open session</,
    },
  ];
  for (const { name, fold, says, button } of cases) {
    const { html, pane } = await drawSplit(fold);
    assert.match(html, /role="group" aria-label="Opens elsewhere"/, `${name} is grouped under Opens elsewhere`);
    assert.match(html, /role="option" aria-selected="true"/, `${name} is selected`);
    assert.ok(pane, `${name} draws a pane`);
    assert.match(pane, says, `${name}'s pane says what is waiting`);
    assert.match(pane, button, `${name}'s pane offers the button that goes there`);
    assert.doesNotMatch(pane, /You are all clear/, `${name}'s pane is not the empty state`);
  }
});

test("a vanished notification target leaves the pane empty even when another approval is first", () => {
  const other = mkSession({ id: "other", state: "awaiting_input", paneDialog: {
    kind: "approval", source: "driver", requestId: "second", prompt: "Run tests?",
    highlighted: 0, options: [{ number: 1, label: "Yes" }, { number: 2, label: "No" }],
  } });
  const entries = inboxSplitEntries(foldAttention({ sessions: [other], reviews: [], ensembles: [] }), [], null);
  assert.equal(initialSplitKey(entries, null, null), "dialog:other");
  const selected = initialSplitKey(entries, "first", null, { dialogTarget: { key: "dialog:first" } });
  assert.equal(selected, null);
  const empty = { selected, seenOpenReportId: null };
  assert.equal(nextSplitSelection(empty, entries, entries, [], null, null, false), null);
  assert.equal(nextSplitSelection(empty, entries, entries, [], null)?.selection.selected, "dialog:other");
});

test("a selected wait gains its live permission choices instead of moving to another session", () => {
  const waiting = mkSession({ id: "waiting", name: "First", state: "awaiting_input" });
  const other = mkSession({ id: "other", name: "Next", state: "awaiting_input" });
  const entries = (first: typeof waiting) =>
    inboxSplitEntries(foldAttention({ sessions: [first, other], reviews: [], ensembles: [] }), [], null);
  const before = entries(waiting).map(entry => entry.key);
  assert.deepEqual(before, ["blocked:waiting", "blocked:other"]);
  const after = entries({ ...waiting, paneDialog: {
    kind: "approval", source: "driver", requestId: "new", prompt: "Run tests?",
    highlighted: 0, options: [{ number: 1, label: "Yes" }, { number: 2, label: "No" }],
  } });
  const change = nextSplitSelection({ selected: before[0]!, seenOpenReportId: null }, after, after, before, null);
  assert.equal(change?.selection.selected, "dialog:waiting");
  assert.equal(change?.movedOn, false);
});

test("a parked menu is answered in the split pane with its numbered options", async () => {
  const parked = mkSession({
    id: "s-menu",
    name: "Menu",
    paneDialog: {
      options: [{ number: 1, label: "Yes" }, { number: 2, label: "No, and tell Claude what to do differently" }],
      highlighted: 1,
      prompt: "Allow Bash(npm run e2e)?",
    } as unknown as ReturnType<typeof mkSession>["paneDialog"],
  });
  const fold = foldAttention({ sessions: [parked], reviews: [], ensembles: [] });
  const { html, pane } = await drawSplit(fold);
  assert.match(html, /role="group" aria-label="Parked on a menu"/);
  assert.match(pane, /No, and tell Claude what to do differently/);
  assert.doesNotMatch(pane, /Answered on the session card, not here/);
});

test("a notification's report that is loading or failed to load is said above the split, and joins the list once ready", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  type Pinned = Parameters<typeof AttentionInbox>[0]["pinned"];
  const draw = (pinned: Pinned) => renderToStaticMarkup(
    withOverlayHost(createElement(AttentionInbox, {
      fold: busyFold(),
      onClose: () => {},
      onDismiss: async () => null,
      onOpenEnsemble: () => {},
      onOpenSession: () => {},
      reports: mkReportControls(null).controls,
      pinned,
    })),
  );
  const loading = draw({ status: "loading" });
  assert.match(loading, /aria-label="Opened from a notification"/);
  assert.match(loading, /Loading the report\.\.\./);
  assert.doesNotMatch(loading, /could not be loaded/);
  assert.doesNotMatch(loading, /data-entry-key="pinned:/);
  assert.match(loading, /role="option" aria-selected="true"[^>]*data-entry-key="review:q-1"/);

  const failed = draw({ status: "failed" });
  assert.match(failed, /role="alert">This report could not be loaded\.<\/p>/);
  assert.doesNotMatch(failed, /Loading the report/);
  assert.doesNotMatch(failed, /data-entry-key="pinned:/);

  const ready = draw({ status: "ready", report: mkReport({ id: "r-9", title: "From a notification", readAt: 5 }) });
  assert.doesNotMatch(ready, /Loading the report|could not be loaded/);
  assert.match(ready, /role="group" aria-label="Opened from a notification"/);
  assert.match(ready, /role="option" aria-selected="true"[^>]*data-entry-key="pinned:r-9"/);
});

/**
 * Drive the split view's selection the way its render does, through a sequence of states: each
 * step is the list and the open report as App hands them over, and the selection is settled again
 * after every one (with the list as last drawn), as the component settles it while rendering.
 */
function settle(selection: SplitSelection, entries: ReturnType<typeof inboxSplitEntries>, drawn: readonly string[], openReportId: string | null) {
  let current = selection;
  let movedOn = false;
  for (let i = 0; i < 4; i += 1) {
    const change = nextSplitSelection(current, entries, entries, drawn, openReportId);
    if (!change) break;
    if (change.selection.selected !== current.selected) movedOn = change.movedOn;
    current = change.selection;
  }
  return { selection: current, movedOn };
}

test("a notification's report that finishes loading while a question is selected becomes the selected row", () => {
  const fold = busyFold();
  const loading = inboxSplitEntries(fold, [], null);
  let state: SplitSelection = { selected: initialSplitKey(loading, null, null), seenOpenReportId: null };
  state = settle(state, loading, loading.map((e) => e.key), null).selection;
  assert.equal(state.selected, "review:q-1");
  // Ready: App pins the report and opens it in the same update. The inbox stays mounted.
  const pinned = mkReport({ id: "r-9", title: "From a notification", readAt: 5 });
  const ready = inboxSplitEntries(fold, [], pinned);
  const after = settle(state, ready, loading.map((e) => e.key), "r-9");
  assert.equal(after.selection.selected, "pinned:r-9");
  assert.equal(after.selection.seenOpenReportId, "r-9");
  assert.equal(after.movedOn, false, "it was asked for, not moved on to");
  assert.equal(nextSplitSelection(after.selection, ready, ready, ready.map((e) => e.key), "r-9"), null);
});

test("a notification click for a report the list already holds selects its row, switching to All from another tab", () => {
  const entries = inboxSplitEntries(busyFold(), [], null);
  const state: SplitSelection = { selected: "review:q-1", seenOpenReportId: null };
  const answer = entriesForTab(entries, "answer");
  const change = nextSplitSelection(state, answer, entries, answer.map((e) => e.key), "r-1");
  assert.ok(change);
  assert.equal(change.selection.selected, "report:r-1");
  assert.equal(change.showAll, true);
  const closed = nextSplitSelection({ selected: "review:q-1", seenOpenReportId: "r-1" }, entries, entries, entries.map((e) => e.key), null);
  assert.deepEqual(closed?.selection, { selected: "review:q-1", seenOpenReportId: null });
});

test("a replacement of the selected report keeps its row and is the report opened in its place", () => {
  const first = mkReport({ id: "r-2", title: "Flake rate up", rootId: "r-2" });
  const replacement = mkReport({ id: "r-3", title: "Flake rate up, fixed", rootId: "r-2", version: 2 });
  const before = inboxSplitEntries(foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [first] }), [], null);
  const after = inboxSplitEntries(foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [replacement] }), [], null);
  // Same row, so the selection stands; the open report still names the old version.
  const state: SplitSelection = { selected: "report:r-2", seenOpenReportId: "r-2" };
  assert.equal(nextSplitSelection(state, after, after, before.map((e) => e.key), "r-2"), null);
  // But the pair the view syncs on changed, and the report to open is the replacement.
  assert.notEqual(reportSyncKey("report:r-2", first), reportSyncKey("report:r-2", replacement));
  assert.equal(reportToToggle(replacement, "r-2", after)?.id, "r-3");
  assert.equal(reportToToggle(replacement, "r-3", after), null);
  const mixed = inboxSplitEntries(busyFold(), [], null);
  assert.equal(reportToToggle(null, "r-1", mixed)?.id, "r-1");
  assert.equal(reportToToggle(null, null, mixed), null);
});

test("a notification's report the Reports rows already list is that row, never a second one", () => {
  const fold = busyFold();
  const listed = inboxSplitEntries(fold, [], mkReport({ id: "r-3", rootId: "r-2", title: "Flake rate up", version: 2 }));
  assert.equal(listed.filter((entry) => entry.type === "pinned").length, 0);
  assert.equal(listed.filter((entry) => entry.key === "report:r-2").length, 1);
  assert.equal(initialSplitKey(listed, null, "r-3"), "report:r-2");
  const other = inboxSplitEntries(fold, [], mkReport({ id: "r-9", title: "Already read", readAt: 5 }));
  assert.equal(other[0]!.key, "pinned:r-9");
});

test("settling the selected report away still closes it on the dashboard, from the copy last seen open", () => {
  const open = mkReport({ id: "r-1", title: "Audit done" });
  const before = inboxSplitEntries(busyFold(), [], null);
  const after = before.filter((entry) => entry.key !== "report:r-1");
  const change = nextSplitSelection({ selected: "report:r-1", seenOpenReportId: "r-1" }, after, after, before.map((e) => e.key), "r-1");
  assert.ok(change);
  assert.equal(change.selection.selected, "report:r-2");
  assert.equal(change.movedOn, true);
  // The row that held the open report is gone from the list, so only the remembered copy can close it.
  assert.equal(reportToToggle(null, "r-1", after), null);
  assert.equal(reportToToggle(null, "r-1", after, open)?.id, "r-1");
  assert.equal(reportToToggle(null, "r-1", after, mkReport({ id: "r-7" })), null);
  const questions = after.filter((entry) => entry.group === "answer");
  assert.equal(reportToToggle(null, "r-1", questions, open)?.id, "r-1");
});

test("a notification for an earlier version of a listed report selects the row holding its replacement, and opens that", () => {
  const fold = busyFold();
  // r-3 replaced r-2 (one chain, root r-2). The notification opened r-2, the earlier version.
  const earlier = mkReport({ id: "r-2", rootId: "r-2", title: "Flake rate up" });
  const entries = inboxSplitEntries(fold, [], earlier);
  assert.equal(entries.filter((entry) => entry.type === "pinned").length, 0, "no second row for the chain");
  const row = entries.find((entry) => entry.key === "report:r-2")!;
  assert.ok(entryHoldsReport(row, "r-2"), "the row stands for the earlier version");
  assert.ok(entryHoldsReport(row, "r-3"));
  const change = nextSplitSelection({ selected: "review:q-1", seenOpenReportId: null }, entries, entries, entries.map((e) => e.key), "r-2");
  assert.equal(change?.selection.selected, "report:r-2");
  assert.equal(reportToToggle(entryReport(row), "r-2", entries)?.id, "r-3");
});

test("an earlier version the list never named finds its chain's row from the copy last seen open", () => {
  const entries = inboxSplitEntries(busyFold(), [], null);
  // The open report is r-2, which this list no longer holds (r-3 replaced it); its chain is r-2.
  const blind = nextSplitSelection({ selected: "review:q-1", seenOpenReportId: null }, entries, entries, entries.map((e) => e.key), "r-2");
  assert.equal(blind?.selection.selected, "review:q-1", "without the chain nothing can be found");
  const found = nextSplitSelection({ selected: "review:q-1", seenOpenReportId: null }, entries, entries, entries.map((e) => e.key), "r-2", "r-2");
  assert.equal(found?.selection.selected, "report:r-2");
  const none = nextSplitSelection({ selected: "review:q-1", seenOpenReportId: null }, entries, entries, entries.map((e) => e.key), "r-8", "r-8");
  assert.equal(none?.selection.selected, "review:q-1");
});

test("an earlier version opened while its replacement's row is selected changes the sync key and opens the replacement; a collapse does not", () => {
  const replacement = mkReport({ id: "r-3", rootId: "r-2", title: "Flake rate up, fixed", version: 2 });
  const entries = inboxSplitEntries(busyFold(), [], null);
  assert.equal(reportSyncKey("report:r-2", replacement, "r-3"), "report:r-2|r-3|");
  // The notification opens r-2, the earlier version: same row, same report held, but the key names
  // the other report open, so the view syncs, and what it opens is the replacement.
  assert.equal(reportSyncKey("report:r-2", replacement, "r-2"), "report:r-2|r-3|r-2");
  assert.equal(reportToToggle(replacement, "r-2", entries)?.id, "r-3");
  assert.equal(reportToToggle(replacement, "r-3", entries), null);
  // Collapsing the card on purpose leaves no report open, which gives the key already synced for
  // the open replacement, so the view does not open it again.
  assert.equal(reportSyncKey("report:r-2", replacement, null), "report:r-2|r-3|");
});

test("opened with an earlier version of a listed report, the inbox starts on the row holding its replacement", () => {
  // r-3 replaced r-2; the notification that opened the inbox named r-2.
  const entries = inboxSplitEntries(busyFold(), [], mkReport({ id: "r-2", rootId: "r-2", title: "Flake rate up" }));
  assert.equal(initialSplitKey(entries, null, "r-2"), "report:r-2");
  assert.equal(initialSplitKey(entries, null, "r-3"), "report:r-2");
});

test("a Did not start row is listed under All only, titled by its reason, and an entry point can open on it", () => {
  const failed = mkTask({
    id: "t-failed", kind: "chat", title: "Plan the skins work", status: "failed", sessionId: null,
    error: "git fetch origin failed",
    launchFailure: { at: 4_000, phase: "prepare", dismissedAt: null, reportTaskId: null, residentProfileId: null, sessionKept: false },
  });
  const fold = foldAttention({
    sessions: [mkSession({ id: "s-ask", name: "Asking" })],
    reviews: [review({ id: "q-1", sessionId: "s-ask" })],
    ensembles: [],
    tasks: [failed],
    launchFailures: true,
  });
  const entries = inboxSplitEntries(fold, [], null);
  const row = entries.find((entry) => entry.type === "item" && entry.item.kind === "launch_failure")!;
  assert.equal(row.group, "notice");
  assert.equal(row.title, "git fetch origin failed");
  assert.equal(row.at, 4_000);
  // Owed no answer, so the To answer tab and its count agree with "Nothing to answer".
  assert.deepEqual(inboxSplitTabCounts(entries), { all: 2, answer: 1, read: 0, snoozed: 0 });
  assert.deepEqual(entriesForTab(entries, "answer").map((entry) => entry.key), ["review:q-1"]);
  assert.equal(initialSplitKey(entries, null, null), "review:q-1", "untargeted, the top row");
  assert.equal(initialSplitKey(entries, null, null, { focusEntryKey: row.key }), row.key);
  assert.equal(initialSplitKey(entries, null, null, { focusEntryKey: "launch-failure:gone" }), "review:q-1", "a key no longer listed falls back");
});

/** A target that answers `closest` from a list of selector fragments it sits inside. */
function within(...inside: string[]): InboxStepKeyEvent["target"] {
  return { closest: (selector) => (inside.find((part) => selector.includes(part)) ? { part: inside } : null) };
}
const OWN = { own: true };
function press(key: string, over: Partial<InboxStepKeyEvent> = {}, scrolls = false): number {
  return inboxStepDelta(
    { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, defaultPrevented: false, target: within(), ...over },
    { ownList: OWN, inScrollRegion: () => scrolls },
  );
}

test("the arrows step the list like J and K, from the tabs, the list and the pane alike", () => {
  assert.equal(press("ArrowDown"), 1);
  assert.equal(press("ArrowUp"), -1);
  assert.equal(press("j"), 1);
  assert.equal(press("K"), -1);
  const ownRow: InboxStepKeyEvent["target"] = { closest: (selector) => (selector.includes("[role='listbox']") ? OWN : null) };
  assert.equal(press("ArrowDown", { target: ownRow }), 1, "a row inside the inbox's own listbox still steps");
  assert.equal(press("ArrowDown", { target: null }), 1);
});

test("other keys, and Left and Right, are not steps, so the tablist keeps its own arrows", () => {
  for (const key of ["ArrowLeft", "ArrowRight", "Enter", "Home", "End", "PageDown", " ", "x"]) {
    assert.equal(press(key), 0, key);
  }
});

test("no step is taken while typing, or with a modifier held", () => {
  assert.equal(press("ArrowDown", { target: within("textarea") }), 0, "a text field");
  assert.equal(press("ArrowUp", { target: within("contenteditable") }), 0, "a contenteditable");
  assert.equal(press("j", { target: within("input") }), 0);
  for (const modifier of ["metaKey", "ctrlKey", "altKey"] as const) {
    assert.equal(press("ArrowDown", { [modifier]: true }), 0, modifier);
    assert.equal(press("j", { [modifier]: true }), 0, modifier);
  }
  assert.equal(press("ArrowDown", { shiftKey: true }), 0, "Shift extends a selection");
  assert.equal(press("J", { shiftKey: true }), 1, "J is typed with Shift");
});

test("the arrows leave a control that handled them, a widget that owns them and a scrolling code block", () => {
  assert.equal(press("ArrowDown", { defaultPrevented: true }), 0);
  for (const role of ["[role='listbox']", "[role='menu']", "[role='radiogroup']", "[role='combobox']", "[role='slider']"]) {
    const other: InboxStepKeyEvent["target"] = { closest: (selector) => (selector.includes(role) ? { other: true } : null) };
    assert.equal(press("ArrowDown", { target: other }), 0, role);
  }
  assert.equal(press("ArrowUp", {}, true), 0, "a focused region that scrolls");
  assert.equal(press("k", {}, true), -1, "K is not an arrow, so a scrolling region does not stop it");
});

test("split inbox puts agent questions first, session control requests second, then workflow cards and workflow runs, with or without questions", () => {
  const asking = mkSession({ id: "s-ask", name: "Asking" });
  const shared = mkSession({
    id: "s-shared",
    name: "Shepherd",
    state: "idle",
    sessionControlRequest: { id: "ctrl-1", reason: "Steer a blocked worker", requestedAt: 500 },
  });
  const run = {
    ...ladderDetail("changes").summary,
    id: "wf-1",
    sessionId: shared.id,
    attention: { need: "hard" as const, since: 100, cause: "out of rounds", stopKey: "wf-1:hard" },
  };
  const authoringCard = review({
    id: "card-1",
    sessionId: "s-gone",
    title: "Publish version 2?",
    decisions: [{ id: "workflow-authoring", question: "Publish version 2?", options: [{ id: "apply", label: "Publish" }] }],
  });

  const withQuestion = inboxSplitEntries(
    foldAttention({
      sessions: [shared, asking],
      reviews: [review({ id: "q-1", sessionId: asking.id, title: "Which linter?" }), authoringCard],
      workflowRuns: [run],
      ensembles: [mkEnsembleSummary({ id: "ens-1", status: "awaiting_decision" })],
    }),
    [],
    null,
  );
  const expectedWithQuestion = [
    "review:q-1",
    "control-request:ctrl-1",
    "authoring-card:card-1",
    "workflow-run:wf-1",
    "ensemble-decision:ens-1",
  ];
  assert.deepEqual(withQuestion.map((entry) => entry.key), expectedWithQuestion);
  assert.deepEqual(entriesForTab(withQuestion, "answer").map((entry) => entry.key), expectedWithQuestion);
  assert.equal(initialSplitKey(withQuestion, null, null), "review:q-1");

  const withoutQuestion = inboxSplitEntries(
    foldAttention({
      sessions: [shared],
      reviews: [authoringCard],
      workflowRuns: [run],
      ensembles: [mkEnsembleSummary({ id: "ens-1", status: "awaiting_decision" })],
    }),
    [],
    null,
  );
  const expectedWithoutQuestion = [
    "control-request:ctrl-1",
    "authoring-card:card-1",
    "workflow-run:wf-1",
    "ensemble-decision:ens-1",
  ];
  assert.deepEqual(withoutQuestion.map((entry) => entry.key), expectedWithoutQuestion);
  assert.deepEqual(entriesForTab(withoutQuestion, "answer").map((entry) => entry.key), expectedWithoutQuestion);
  assert.equal(initialSplitKey(withoutQuestion, null, null), "control-request:ctrl-1");
  assert.equal(
    initialSplitKey(withoutQuestion, shared.id, null, { sessionTargeted: true }),
    "control-request:ctrl-1",
    "a session holding both a control request and a workflow run opens on the control request first",
  );
});
