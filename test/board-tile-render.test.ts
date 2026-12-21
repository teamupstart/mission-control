import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BoardView } from "../src/web/components/layouts/BoardView.tsx";
import { ConsoleView } from "../src/web/components/layouts/ConsoleView.tsx";
import type { SessionViewProps } from "../src/web/components/layouts/types.ts";
import type { Session } from "../src/shared/types.ts";
import { pipelineRunKeyOf, type PipelineRun } from "../src/shared/pipeline.ts";
import type { WorkflowRunSummary } from "../src/shared/workflow.ts";
import { meta, mkSession } from "./helpers/session-fixture.ts";
import { RuntimeMetaRow, WorkflowActionWait } from "../src/web/components/session-bits.tsx";
import type { SessionFilesController } from "../src/web/lib/sessionFiles.ts";

// The board tile is meant to be triaged WITHOUT opening it, so what's worth testing is the
// static markup of a tile with nothing selected: it must surface the live activity,
// workflow disclosure, and runtime meta with its context number. Rendered rather than driven through
// a browser - this dashboard's SSE stream blocks Chrome automation, and renderToStaticMarkup
// answers "what's in the tile" with no daemon and no flake. createElement, not JSX, because the
// runner's glob only matches .test.ts.

function props(sessions: Session[]): SessionViewProps {
  return {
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
  };
}

function render(session: Session): string {
  return renderToStaticMarkup(createElement(BoardView, props([session])));
}

const workflowRun: WorkflowRunSummary = {
  id: "run",
  bindingId: "binding",
  workflowId: "workflow",
  workflowName: "No-Mistakes Review",
  workflowVersion: 4,
  sessionId: "session",
  noteKey: "note",
  status: "waiting_for_session",
  phase: "repair_wait",
  round: 2,
  maxRepairRounds: 5,
  activePersonaNames: [],
  failedPersonaCount: 1,
  bypassedPersonaReview: false,
  gate: "none",
  gatePrNumber: null,
  gateHeadShort: null,
  reviewPosture: null,
  uncertainDeliveryCount: 0,
  refusedDeliveryCount: 0,
  updatedAt: 10,
};

test("the keyboard-selected tile is marked without opening its console detail", () => {
  const session = mkSession();
  const selectedProps = { ...props([session]), selectedId: session.id };
  const html = renderToStaticMarkup(createElement(BoardView, selectedProps));
  assert.match(html, /class="tile [^"]*selected/);
  assert.match(html, /aria-current="true"/);
  assert.doesNotMatch(html, /class="board-col[^"]* is-rail/);
  assert.match(html, /class="board-detail" aria-hidden="true"/);
});

test("a profile with no stored preference draws the card the previous release drew", () => {
  // D2, from the rendering side. Every optional item is customizable now, and the one
  // thing that must NOT have changed is what an operator sees on upgrade: the shipped
  // default is "today's card", not "everything this build knows how to draw".
  //
  // These run with no `localStorage` and no daemon, so `useUiConfig` reads the shipped
  // defaults - which is exactly the profile being described.
  const html = render(mkSession());
  assert.match(html, /tile-goal/);
  assert.match(html, /tile-activity/);
  assert.match(html, /tile-runtime-line/);
  assert.match(html, /card-runtime/);
  assert.match(html, /tile-foot/);
  assert.match(html, /tile-branch[^>]*>harness\/app-bugfixes/);
  assert.match(html, /tile-seen/);
  // And the one item that is new to the card is absent until it is asked for. `/wt/` is
  // the fixture's cwd, which no card has ever printed.
  assert.doesNotMatch(html, /tile-worktree/);
  // The foot, byte for byte, which is the row this feature changed most: two cells with
  // nothing between them and nothing wrapping them.
  assert.ok(html.includes(
    '<span class="tile-foot"><span class="tile-branch">harness/app-bugfixes</span>'
    + '<span class="tile-seen"></span></span>',
  ), "the default card's foot is no longer the branch-and-timestamp row it was");
});

test("the tile shows what the session is doing right now", () => {
  const html = render(mkSession());
  assert.match(html, /tile-activity/);
  assert.match(html, /editing ConsoleDetail\.tsx/);
});

test("a bound workflow is a run named in place, not a navigation flag", () => {
  const session = mkSession();
  const viewProps = {
    ...props([session]),
    workflowRunsBySession: new Map([[session.id, [{ ...workflowRun, sessionId: session.id }]]]),
    onOpenWorkflowRun: () => {},
  };
  const html = renderToStaticMarkup(createElement(BoardView, viewProps));

  assert.match(html, /tile-workflow-disclosure/);
  assert.match(html, /No-Mistakes Review/);
  assert.match(html, /Review changes/);
  assert.match(html, /Loading the current stage/);
  assert.match(
    html,
    /aria-label="Open No-Mistakes Review v4 workflow run: Review changes"/,
  );
  assert.doesNotMatch(html, /tf-workflow/);

  // And what the SHIPPED profile does not draw. These run with no `localStorage` and no
  // daemon, so `useUiConfig` reads the defaults - where `workflowDetails` is off. The
  // expand control and the chord hint that names its key (`v`, not the `e` this shipped
  // with - the review queue's badge took `e` when it got a chord of its own) are behind
  // that checkbox now, and `test/board-card-items.test.ts` renders a real tile with the
  // box checked to prove both halves move.
  assert.doesNotMatch(html, /Show full workflow/);
  assert.doesNotMatch(html, /tile-workflow-disclosure-row/);
  assert.doesNotMatch(html, /<kbd class="kb-hint" aria-hidden="true">v<\/kbd>/);
  // What the default DOES keep, so this is a claim about the reasons rather than about the
  // run: the whole repair-round budget, named pip by pip, with the round count beside it.
  assert.match(html, /class="wf-repair-meter"/);
  assert.match(html, /class="wf-repair-count">R2 \/ 5</);
});

test("a settled session omits the ticker rather than animating over a still session", () => {
  // Once a session settles, `activity` holds a status label ("idle", "ended (logout)"),
  // not a live action - and the ticker's glyph spins, which would misreport it as busy.
  for (const state of ["idle", "awaiting_input", "exited"] as const) {
    const html = render(mkSession({ state, activity: "idle" }));
    assert.doesNotMatch(html, /tile-activity/, `${state} should not carry a live ticker`);
  }
});

test("the runtime row carries the context percentage, not just a bare meter", () => {
  const html = render(mkSession());
  assert.match(html, /card-runtime/);
  assert.match(html, /Opus 4\.8/);
  assert.match(html, /62%/);
});

for (const nativeEffort of ["minimal", "off"]) test(`Pi's native ${nativeEffort} effort remains a reading on the tile and standalone runtime row`, () => {
  const reading = meta({ thinkingLevel: null, nativeEffort, thinkingEnabled: nativeEffort !== "off" });
  const tile = render(mkSession({ agent: "pi", meta: reading }));
  assert.match(tile, new RegExp(`<span[^>]*aria-label="Reasoning effort: ${nativeEffort}"[^>]*>${nativeEffort}</span>`));
  assert.doesNotMatch(tile, /<button[^>]*aria-label="Reasoning effort:/);
  const standalone = renderToStaticMarkup(createElement(RuntimeMetaRow, { meta: reading }));
  assert.match(standalone, new RegExp(`rt-think-${nativeEffort}`));
  assert.doesNotMatch(standalone, /rt-think-null/);
  assert.match(standalone, new RegExp(`>${nativeEffort}</span>`));
  assert.doesNotMatch(standalone, /<button/);
});

test("a session with no meta simply omits the runtime row", () => {
  const bare = mkSession({ meta: null, activity: null });
  const html = render(bare);
  assert.doesNotMatch(html, /card-runtime/);
  assert.doesNotMatch(html, /tile-activity/);
  // ...but the tile itself still renders.
  assert.match(html, /App Bugfixes/);
});

test("a lapsed-hook session omits the ticker rather than animating a stale label", () => {
  // When hooks lapse past the overlay TTL the passive poller refreshes `state` from the
  // transcript but leaves `activity` at its stale overlay value, so a session can read
  // working with a settled label. `instrumented` is false in exactly that case.
  const html = render(mkSession({ instrumented: false, state: "working", activity: "idle" }));
  assert.doesNotMatch(html, /tile-activity/);
});

// ---- idle, but held by an open workflow run ----
//
// The board files a session bound to a live run under `idle`, correctly - the agent did finish
// its turn. What it must not do is present it as one of the agents you can dispatch to. These
// pin the three marks that say otherwise: the section rule, the split count, and the tag on the
// tile itself.

/** Two idle sessions, the second of which an open run holds. */
function idlePair(): { free: Session; held: Session } {
  return {
    free: mkSession({ id: "free-1", name: "aaa free", state: "idle", activity: null }),
    held: mkSession({ id: "held-1", name: "bbb held", state: "idle", activity: null }),
  };
}

function heldProps(open: boolean): SessionViewProps {
  const { free, held } = idlePair();
  return {
    ...props([free, held]),
    workflowRunsBySession: new Map([
      [
        held.id,
        [{
          ...workflowRun,
          sessionId: held.id,
          status: open ? ("running" as const) : ("completed" as const),
        }],
      ],
    ]),
    onOpenWorkflowRun: () => {},
  };
}

test("the idle column splits into free and held, with the held ones last", () => {
  const html = renderToStaticMarkup(createElement(BoardView, heldProps(true)));
  assert.match(html, /fleet-section-free/);
  assert.match(html, /fleet-section-held/);
  assert.match(html, /held by a workflow/);
  // The section no longer promises that every held run advances automatically.
  assert.match(html, /Open its run for the current step and available actions/);
  // Free rule before held rule, and the held tile after both.
  assert.ok(
    html.indexOf("fleet-section-free") < html.indexOf("fleet-section-held"),
    "the free rule must come first",
  );
  assert.ok(
    html.indexOf("fleet-section-held") < html.indexOf("bbb held"),
    "the held session must sit under the held rule",
  );
  assert.ok(
    html.indexOf("aaa free") < html.indexOf("fleet-section-held"),
    "the free session must sit above the held rule",
  );
});

test("the idle column shows free and held counts in their sections only", () => {
  const html = renderToStaticMarkup(createElement(BoardView, heldProps(true)));
  assert.match(html, /<b>free<\/b><span class="fleet-section-n">1</);
  assert.match(html, /<b>held by a workflow<\/b><span class="fleet-section-n">1</);
  assert.doesNotMatch(html, /class="board-col-n/);
});

test("a held tile carries its own tag, since the section rule scrolls away", () => {
  const html = renderToStaticMarkup(createElement(BoardView, heldProps(true)));
  assert.match(html, /class="tile [^"]*is-held/);
  // `aria-describedby` sits between the class and the text: the tag is Tooltip-wrapped, which
  // is the point - the tag is two words and the tooltip is where the run is named.
  assert.match(html, /class="tile-held"[^>]*>held</);
  assert.match(html, /Held by No-Mistakes Review - the run owns this session/);
});

test("a column where everything is held shows only the Held section count", () => {
  const held = mkSession({ id: "held-only", name: "held", state: "idle", activity: null });
  const viewProps = {
    ...props([held]),
    workflowRunsBySession: new Map([
      [held.id, [{ ...workflowRun, sessionId: held.id, status: "running" as const }]],
    ]),
    onOpenWorkflowRun: () => {},
  };
  const html = renderToStaticMarkup(createElement(BoardView, viewProps));
  assert.doesNotMatch(html, /class="board-col-n/);
  assert.doesNotMatch(html, /fleet-section-free/);
  assert.match(html, /<b>held by a workflow<\/b><span class="fleet-section-n">1</);
});

test("a CLOSED run holds nothing: the column goes back to one count and no rules", () => {
  // The regression this guards is a session pinned under "held by a workflow" forever because
  // the run it was bound to finished. `workflowRunIsOpen` is the only thing keeping the two
  // apart, and it reads an append-only status union.
  const html = renderToStaticMarkup(createElement(BoardView, heldProps(false)));
  assert.doesNotMatch(html, /fleet-section-held/);
  assert.doesNotMatch(html, /class="tile [^"]*is-held/);
  assert.doesNotMatch(html, /n-free/);
  assert.match(html, /class="board-col-n">2</);
});

test("a held session that needs you is not tagged, and does not leave needs-you", () => {
  // Held-ness is scoped to `idle` in BOTH the ordering and the tile, and this is where the two
  // have to agree: a session parked on a question is the most actionable row on the board, and
  // a "held" tag there would say the run will handle it when only a human can.
  const asking = mkSession({
    id: "asking-1",
    name: "asking",
    state: "awaiting_input",
    stateConfirmed: true,
    activity: null,
  });
  const viewProps = {
    ...props([asking]),
    workflowRunsBySession: new Map([
      [asking.id, [{ ...workflowRun, sessionId: asking.id, status: "running" as const }]],
    ]),
    onOpenWorkflowRun: () => {},
  };
  const html = renderToStaticMarkup(createElement(BoardView, viewProps));
  assert.doesNotMatch(html, /class="tile-held"/);
  assert.doesNotMatch(html, /fleet-section-held/);
});

// ---- the pipeline phase meter, from the board's own side ----
//
// The meter's own arithmetic is `test/pipeline-phase-meter.test.ts`. What only this file can
// say is that `BoardView` performs the CLIENT-SIDE JOIN at all: the session carries three
// coordinates and the run lives in a separate map, and nothing between them is typed - so a
// key spelled a hair differently is a card that silently draws no meter forever, on the one
// surface this feature exists for.

const PIPELINE_REPO = "/repo";

/** A session an engine is driving, correlated to `PIPELINE_RUN` below. */
function drivenSession(): Session {
  return mkSession({
    id: "driven-1",
    name: "driven",
    pipeline: {
      provider: "ai-conductor",
      repoRoot: PIPELINE_REPO,
      slug: "add-widgets",
      step: "stories",
    },
  });
}

const PIPELINE_RUN: PipelineRun = {
  provider: "ai-conductor",
  repoRoot: PIPELINE_REPO,
  slug: "add-widgets",
  worktree: "/repo/.worktrees/add-widgets",
  tier: "M",
  track: "product",
  steps: [
    { name: "worktree", state: "done" },
    { name: "memory", state: "done" },
    { name: "explore", state: "done" },
    { name: "stories", state: "in_progress" },
    { name: "build", state: "pending" },
  ],
  lastStep: "stories",
  halt: null,
  group: "building",
  prUrl: null,
  costTokens: null,
  updatedAt: 0,
};

function drivenProps(session: Session): SessionViewProps {
  return {
    ...props([session]),
    pipelineRunByKey: new Map([[pipelineRunKeyOf(PIPELINE_RUN), PIPELINE_RUN]]),
    onOpenPipelineRun: () => {},
  };
}

test("a correlated card draws the phase meter for the run its link names", () => {
  const html = renderToStaticMarkup(createElement(BoardView, drivenProps(drivenSession())));
  assert.match(html, /class="tile-phase-meter"/);
  assert.match(html, /aria-label="add-widgets pipeline phases"/);
  // Five segments, and a count over the run's OWN sequential steps rather than a frozen 22.
  assert.equal(html.match(/class="tpm-seg/g)?.length, 5);
  assert.match(html, /class="tpm-count">3\/5</);
  assert.match(html, /class="tpm-now workflow-running">DECIDE</);
});

test("a session with no pipeline correlation draws no meter at all", () => {
  // The overwhelmingly common case: `Session.pipeline` is null on every fleet with no
  // pipeline provider enabled, so this is what an ordinary installation renders. Passed the
  // populated map deliberately - the gate has to be the session's link, not an empty map.
  const html = renderToStaticMarkup(createElement(BoardView, drivenProps(mkSession())));
  assert.doesNotMatch(html, /tile-phase-meter/);
  assert.doesNotMatch(html, /tpm-seg/);
});

test("a correlation whose run has not arrived yet draws no meter rather than an empty one", () => {
  // Not an error state. The link rides the session's own frame while the projection is a
  // separate collection, so a card can know its slug a tick before the run lands.
  const html = renderToStaticMarkup(
    createElement(BoardView, { ...props([drivenSession()]), onOpenPipelineRun: () => {} }),
  );
  assert.match(html, /class="tile /, "the card itself still renders");
  assert.doesNotMatch(html, /tile-phase-meter/);
});

test("the meter joins beside the cluster head rather than replacing it", () => {
  // The head names the run and is not on the customization list; the meter is progress and
  // is. Both are drawn, and the meter does not repeat the head's slug as a second button.
  const html = renderToStaticMarkup(createElement(BoardView, drivenProps(drivenSession())));
  assert.match(html, /board-pipeline-head/);
  assert.match(html, /tile-phase-meter/);
  assert.doesNotMatch(html, /class="tile-phase-meter"[^>]*>[\s\S]{0,400}?<button/);
});

test("Fleet action waits remain visible across multiple repositories and disappear at completion", () => {
  const waiting = { ...workflowRun, status: "waiting_for_action" as const,
    actionWait: "awaiting_pull_request" as const, workflowName: "Plan validation" };
  const operator = { ...waiting, id: "other-run", workflowName: "Other repository",
    actionWait: "needs_operator" as const };
  const html = renderToStaticMarkup(createElement(WorkflowActionWait, { runs: [waiting, operator] }));
  assert.match(html, /Plan validation/);
  assert.match(html, /Next: Mission Control verifies the pull request/);
  assert.match(html, /Other repository/);
  assert.match(html, /Next: you must answer/);
  for (const status of ["completed", "cancelled", "failed"] as const) {
    assert.equal(renderToStaticMarkup(createElement(WorkflowActionWait, {
      runs: [{ ...waiting, status }],
    })), "");
  }
});

test("an idle stall is drawn in Idle's Stalled section with what is open and the fix", () => {
  // App hands the views the idle stalls; a card in the section carries the tag,
  // the fact sheet and its fixes, and its section counts the stalled cards.
  const stalled = mkSession({
    id: "stalled", name: "amber-lynx", state: "idle", activity: "Ran npm test (2 failing)",
    task: { ...mkSession().task!, id: "task-stalled", title: "Fix login redirect loop", status: "running" },
  });
  const free = mkSession({ id: "free", name: "quiet-otter", state: "idle", activity: null });
  const stall = {
    sessionId: stalled.id, kind: "unfinished-work" as const, forMs: 34 * 60_000,
    reason: "idle 34m with work unfinished",
    facts: { kind: "unfinished-work" as const, task: { id: "task-stalled", title: "Fix login redirect loop" }, queueOpen: 0 },
    fingerprint: "fp",
  };
  const html = renderToStaticMarkup(createElement(BoardView, {
    ...props([stalled, free]),
    stalledById: new Map([[stalled.id, stall]]),
    onDismissStall: () => {},
  }));
  assert.doesNotMatch(html, /class="board-col-n/);
  assert.match(html, /<b>stalled<\/b><span class="fleet-section-n">1</);
  assert.match(html, /class="tile [^"]*is-stalled/);
  assert.match(html, /<span class="tile-stalled"[^>]*>stalled<\/span>/);
  assert.match(html, /<dt>Task<\/dt><dd>Fix login redirect loop<span class="stalled-task-status"> · in progress<\/span><\/dd>/);
  assert.match(html, /<dt>Last<\/dt><dd class="is-muted">Ran npm test \(2 failing\)<\/dd>/);
  assert.match(html, /data-inbox-action="nudge"/);
  assert.match(html, /data-inbox-action="mark-done"/);
  assert.match(html, /aria-label="Dismiss amber-lynx from Stalled"/);
  // Free comes first, then the Stalled rule, then the stalled card.
  assert.ok(html.indexOf("quiet-otter") < html.indexOf("fleet-section-stalled"));
  assert.ok(html.indexOf("fleet-section-stalled") < html.indexOf("amber-lynx"));

  // Without the map (no idle stalls), nothing about the section is drawn.
  const off = renderToStaticMarkup(createElement(BoardView, props([stalled, free])));
  assert.doesNotMatch(off, /stalled/i);
});

test("a parked Inbox link groups Idle once and only a real stall supplies age and dismissal", () => {
  const session = mkSession({ id: "parked", name: "maple", state: "idle" });
  const view = {
    ...props([session]),
    workflowRunsBySession: new Map([[session.id, [{ ...workflowRun, sessionId: session.id }]]]),
    workflowInboxLinks: new Map([[session.id, "workflow-run:one"]]),
    onOpenInboxItem: () => {},
    onDismissStall: () => {},
  };
  const board = renderToStaticMarkup(createElement(BoardView, view));
  const rail = renderToStaticMarkup(createElement(ConsoleView, view));
  for (const html of [board, rail]) {
    assert.match(html, /fleet-section-stalled/);
    assert.doesNotMatch(html, /is-held/);
  }
  assert.match(board, />In your Inbox</);
  assert.doesNotMatch(board, /tile-stalled-age|Dismiss maple from Stalled|data-inbox-action="resubmit"/);
  const stall = { sessionId: session.id, kind: "unfinished-work" as const, reason: "Open work", forMs: 120_000 };
  const both = renderToStaticMarkup(createElement(BoardView, {
    ...view, stalledById: new Map([[session.id, stall]]),
  }));
  assert.match(both, /fleet-section-n">1</);
  assert.match(both, />In your Inbox</);
  assert.match(both, />Open work</);
  assert.match(both, /tile-stalled-age">2m</);
  assert.match(both, /Dismiss maple from Stalled/);
});

test("a held session that stalled reads stalled, never held, on the Board card and the Console rail", () => {
  // The ordering takes it out of the held partition because "a workflow owns the next turn" is no
  // longer true of it; the tag and its tooltip must not say it on the card or the row either.
  const session = mkSession({ id: "held-stalled", name: "slate-finch", state: "idle", activity: null });
  const runs = new Map([[session.id, [{ ...workflowRun, sessionId: session.id }]]]);
  const stall = {
    sessionId: session.id, kind: "workflow-parked" as const, forMs: 30 * 60_000,
    reason: "idle 30m - No-Mistakes Review repair round 2 never reopened",
    facts: {
      kind: "workflow-parked" as const, runId: "run", workflowName: "No-Mistakes Review", status: "waiting_for_session" as const,
      round: 2, resubmittable: true, externalSource: null, unpushedCommits: 0,
    },
    fingerprint: "held-stalled",
  };
  const withStall = { ...props([session]), workflowRunsBySession: runs, stalledById: new Map([[session.id, stall]]) };
  for (const html of [
    renderToStaticMarkup(createElement(BoardView, withStall)),
    renderToStaticMarkup(createElement(ConsoleView, withStall)),
  ]) {
    assert.match(html, />stalled</);
    assert.doesNotMatch(html, /class="(tile|rail)-held"/);
    assert.doesNotMatch(html, /is-held/);
    assert.doesNotMatch(html, /Held by No-Mistakes Review/);
  }
  // The same session with no stall is held, as before.
  const heldOnly = { ...props([session]), workflowRunsBySession: runs };
  assert.match(renderToStaticMarkup(createElement(BoardView, heldOnly)), /class="tile-held"/);
  assert.match(renderToStaticMarkup(createElement(ConsoleView, heldOnly)), /class="rail-held"/);
});
