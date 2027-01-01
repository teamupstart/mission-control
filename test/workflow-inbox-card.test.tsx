import { WORKFLOW_LIMITS } from "../src/shared/workflow.ts";
import { stageExceptionDecision } from "../src/shared/workflow-stage-exceptions.ts";
import { projectInboxStageLedger } from "../src/server/workflows/stage-ledger.ts";
import { stageLedgerText } from "../src/modv2/hooks/inbox-card.ts";
import { recoveryChoicesFor, workflowAttentionMoves } from "../src/shared/workflow-recovery-moves.ts";
import { workflowStageLedger } from "../src/shared/workflow-stage-status.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { foldAttention } from "../src/shared/inbox/fold.ts";
import { WorkflowRunContent } from "../src/web/components/WorkflowRunCard.tsx";
import { LADDER_NODE, attempt, ladderDetail } from "./helpers/workflow-ladder.ts";
import { withWorkflowRecovery } from "./helpers/workflow-recovery.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { StageLedger, stageTone } from "../src/web/components/WorkflowStageLedger.tsx";
import type { WorkflowAttentionMove } from "../src/shared/workflow-recovery-moves.ts";
import type { WorkflowLedgerMember, WorkflowStageLedger } from "../src/shared/workflow-stage-ledger.ts";

for (const [need, status, phase, labels] of [
  ["hard", "blocked", "delivery_uncertain", ["Mark delivered", "Discard and send new round"]],
  ["hard", "blocked", "inspector_disabled", ["Open Trust settings"]],
  ["owed", "waiting_for_session", "persona_feedback", ["Continue", "Tell it to push"]],
  ["stall", "waiting_for_pr", "inspector_missing_pr", ["Continue", "for 22 minutes"]],
  ["failed", "failed", "failed_outcome", ["Run again", "Tell it to open a PR"]],
] as const) {
  test(`workflow card: ${need} ${phase} offers the current moves without confirmation`, () => {
    const session = mkSession({ state: "idle" });
    const detail = ladderDetail(phase === "delivery_uncertain" ? "uncertain" : "changes");
    Object.assign(detail.run, { status, currentPhase: phase });
    Object.assign(detail.summary, { status, phase, sessionId: session.id, repoRoot: "/work/api",
      attention: { need, since: Date.now() - 22 * 60_000, cause: "Stopped", stopKey: phase } });
    const resolved = withWorkflowRecovery(detail);
    const [item] = foldAttention({ sessions: [session], ensembles: [], reviews: [], workflowRuns: [resolved.summary] }).items;
    assert.ok(item?.kind === "workflow_run");
    const render = (publishable: boolean) => renderToStaticMarkup(
      <WorkflowRunContent item={item} subject={{ name: session.name, colorId: null }}
        moves={item.moves(resolved, { publishable, canMessage: true })}
        onOpenRun={() => {}} onOpenSession={() => {}} onDismiss={() => {}} onLeave={() => {}}
        rules={{ onRemindLater: async () => null, onShowNow: async () => null }} />,
    );
    const html = render(true);
    for (const label of [...labels, session.name, "api", "Stopped", "Remind me later", "Dismiss", "Open run"]) {
      assert.ok(html.includes(label), label);
    }
    // In the header, before anything that changes the run.
    assert.match(html, /^<section[^>]*><header class="inbox-head">.*?>Open session<.*?<\/header>/s);
    assert.doesNotMatch(html, /role="dialog"/);
    if (need !== "failed") {
      assert.match(html, /Cancel and open PR/);
      assert.match(render(false), /Cancel run/);
    }
  });
}

test("Stage ledger shows the failed judge and removes the legacy skip from dashboard and session choices", () => {
  const detail = ladderDetail("changes");
  detail.run.status = detail.summary.status = "blocked";
  detail.run.currentPhase = detail.summary.phase = "judge_repair_limit";
  detail.run.gateState = { nodeId: LADDER_NODE.evidence, persona: "Test Evidence Auditor", maxRounds: 2 };
  detail.summary.recovery = { ...detail.summary.recovery!, primary: null, operations: ["cancel"] };
  detail.summary.attention = { need: "hard", since: 1, cause: "Judge needs a repair decision", stopKey: "judge" };
  const facts = { publishable: true, canMessage: true };
  assert.ok(workflowAttentionMoves(detail, facts).some(move => move.request?.action === "set-nodes-disabled"));
  assert.ok(recoveryChoicesFor(detail, true)?.choices.some(choice => /Skip/.test(choice.label)));
  const moves = workflowAttentionMoves(detail, { ...facts, stageLedger: true });
  assert.ok(moves.every(move => move.request?.action !== "set-nodes-disabled"));
  assert.ok(!recoveryChoicesFor(detail, true, true)?.choices.some(choice => /Skip/.test(choice.label)));
  const session = mkSession({ state: "idle" });
  detail.summary.sessionId = session.id;
  const [item] = foldAttention({ sessions: [session], ensembles: [], reviews: [], workflowRuns: [detail.summary] }).items;
  assert.ok(item?.kind === "workflow_run");
  const ledger = workflowStageLedger(detail, { redact: String, readArtifact: () => ({ state: "unavailable" }) })!;
  const html = renderToStaticMarkup(<WorkflowRunContent item={item} subject={{ name: "Review session", colorId: null }}
    moves={moves} ledger={ledger} onOpenRun={() => {}} onOpenSession={() => {}} onDismiss={() => {}} onLeave={() => {}} />);
  assert.match(html, /Stage progress.*Test Evidence Auditor.*Changes requested.*Failure evidence/s);
  assert.doesNotMatch(html, />More</);
  assert.doesNotMatch(html, /Skip judge|data-dialog-default/);
  assert.match(html, /Why this run stopped.*Judge needs a repair decision.*Needs a decision.*Stage progress/s, "the stop leads the card");
  assert.match(html, /aria-current="step"/);
});

test("Stage evidence keeps a separate delivery stop cause when detail is ready or unavailable", () => {
  const detail = ladderDetail("uncertain");
  const session = mkSession({ state: "idle" });
  detail.summary.sessionId = session.id;
  detail.summary.attention = { need: "hard", since: 1, cause: "Delivery awaits confirmation", stopKey: "delivery" };
  const [item] = foldAttention({ sessions: [session], ensembles: [], reviews: [], workflowRuns: [detail.summary] }).items;
  assert.ok(item?.kind === "workflow_run");
  const ledger = workflowStageLedger(detail, { redact: String, readArtifact: () => ({ state: "unavailable" }) });
  assert.ok(ledger);
  const render = (evidence: typeof ledger | "unavailable") => renderToStaticMarkup(
    <WorkflowRunContent item={item} subject={{ name: "Review session", colorId: null }}
      moves={[]} ledger={evidence} onOpenRun={() => {}} onOpenSession={() => {}} onDismiss={() => {}} onLeave={() => {}} />,
  );
  assert.match(render(ledger), /Delivery awaits confirmation.*Changes requested/s);
  assert.match(render("unavailable"), /Delivery awaits confirmation.*Stage evidence · Unavailable/s);
});

test("The selected ledger labels each artifact state and references only available output in run history", () => {
  const detail = ladderDetail("changes");
  detail.summary.attention = { need: "hard", since: 1, cause: "Check stopped", stopKey: "check" };
  detail.attempts = [attempt(LADDER_NODE.typecheck, {
    state: "error", verdict: null, error: "Check could not finish",
    commandArtifacts: [{
      id: "check-stdout", kind: "stdout", availability: "retained", captureState: "complete",
      retainedBytes: 15, observedBytes: 15, droppedBytes: 0, sha256: null, unavailableReason: null,
    }],
  })];
  const session = mkSession({ state: "idle" });
  detail.summary.sessionId = session.id;
  const [item] = foldAttention({ sessions: [session], ensembles: [], reviews: [], workflowRuns: [detail.summary] }).items;
  assert.ok(item?.kind === "workflow_run");

  for (const [state, label] of [
    ["available", "Retained in run history"],
    ["empty", "Empty"],
    ["corrupt", "Unreadable"],
    ["stale", "No longer current"],
    ["unavailable", "Unavailable"],
    ["loading", "Loading"],
  ] as const) {
    const ledger = workflowStageLedger(detail, {
      redact: String, readArtifact: () => ({ state, excerpt: state === "available" ? "Check log line." : undefined }),
    });
    assert.ok(ledger);
    const html = renderToStaticMarkup(<WorkflowRunContent item={item} subject={{ name: "Review session", colorId: null }}
      moves={[]} ledger={ledger} onOpenRun={() => {}} onOpenSession={() => {}} onDismiss={() => {}} onLeave={() => {}} />);
    assert.match(html, /<summary[^>]*>Failure evidence<\/summary>/);
    assert.deepEqual(html.match(/<p>stdout · [^<]+<\/p>/g), [`<p>stdout · ${label}</p>`], state);
    assert.equal(html.includes(" in run history"), state === "available", state);
  }
});

test("The selected ledger default starts the next round and carries the shown stop revision", () => {
  const detail = ladderDetail("changes");
  detail.summary.attention = { need: "owed", since: 1, cause: "Waiting for resubmission", stopKey: "owed" };
  const moves = workflowAttentionMoves(detail, { publishable: true, canMessage: true, stageLedger: true });
  const next = moves.find(move => move.nextRound);
  assert.equal(next?.label, "Start next round");
  assert.equal(next?.input, null);
  assert.equal(next?.request?.action, "resubmit");
  assert.match(JSON.stringify(next?.request), /"expectedInboxStopKey":"owed"/);
  const session = mkSession({ state: "idle" });
  detail.summary.sessionId = session.id;
  const [item] = foldAttention({ sessions: [session], ensembles: [], reviews: [], workflowRuns: [detail.summary] }).items;
  assert.ok(item?.kind === "workflow_run");
  const ledger = workflowStageLedger(detail, { redact: String, readArtifact: () => ({ state: "unavailable" }) })!;
  const html = renderToStaticMarkup(<WorkflowRunContent item={item} subject={{ name: "Review session", colorId: null }}
    moves={moves} ledger={ledger} onOpenRun={() => {}} onOpenSession={() => {}} onDismiss={() => {}} onLeave={() => {}} />);
  assert.match(html, /Why this run stopped.*aria-keyshortcuts="Meta\+Enter Control\+Enter"[^>]*>Start next round.*Open run.*Dismiss.*Stage progress/s);
  assert.equal(html.match(/btn-primary/g)?.length, 1);
});

function scopedCommandStop() {
  const session = mkSession({ state: "idle" });
  const detail = structuredClone(ladderDetail("changes"));
  const target = detail.version!.graph.nodes.find(node => node.id === LADDER_NODE.test)!;
  assert.equal(target.kind, "check");
  target.optionalForRecovery = true;
  const submission = detail.submissions.at(-1)!;
  submission.status = "failed";
  const failure = attempt(target.id, { state: "error", verdict: null, failureKind: "command_timeout" });
  detail.attempts = [failure];
  detail.stageExceptionFreshnessKnown = true;
  Object.assign(detail.run, { status: "blocked", currentPhase: "infrastructure_error",
    gateState: { nodeId: target.id, failedAttemptId: failure.id } });
  Object.assign(detail.summary, { sessionId: session.id, status: "blocked", phase: "infrastructure_error",
    attention: { need: "hard", since: 1, cause: "Command needs attention", stopKey: "scoped-stop" } });
  return { session, detail, target, submission, failure };
}

type Stop = ReturnType<typeof scopedCommandStop>;
const unavailabilityCases: Array<{ reason: string; scenario?: string; change: (stop: Stop) => void }> = [
  { reason: "This stop does not record an eligible execution error.",
    change: ({ detail }) => { detail.run.currentPhase = detail.summary.phase = "judge_repair_limit"; } },
  { reason: "The current full review attempt could not be verified.",
    change: ({ submission }) => { submission.status = "running"; } },
  { reason: "This run has no active session checkout for a scoped rerun.",
    change: ({ detail }) => { detail.binding.sessionCwd = null; } },
  { reason: "No failed member was recorded for this stop.",
    change: ({ detail, target }) => { detail.run.gateState = { nodeId: target.id }; } },
  { reason: "The current failure has no matching execution error.", scenario: "missing attempt",
    change: ({ detail }) => { detail.attempts = []; } },
  { reason: "The current failure has no matching execution error.", scenario: "mismatched attempt",
    change: ({ failure }) => { failure.id = "different-attempt"; } },
  { reason: "The failed member could not be located in the pinned workflow.",
    change: ({ detail, target }) => {
      const graph = detail.version!.graph;
      graph.nodes = graph.nodes.filter(node => node.id !== target.id);
    } },
  { reason: "The pinned workflow does not permit skipping this member.",
    change: ({ target }) => { delete target.optionalForRecovery; } },
  { reason: "The attempt does not record an eligible timeout or provider error.",
    change: ({ failure }) => { delete failure.failureKind; } },
  { reason: "The checkout evidence needed for a scoped rerun is unavailable.",
    change: ({ detail }) => { delete detail.stageExceptionFreshnessKnown; } },
  { reason: "The failed member has no position on the pinned success path.",
    change: ({ detail, target }) => {
      const graph = detail.version!.graph;
      graph.edges = graph.edges.filter(edge => edge.source !== target.id && edge.target !== target.id);
    } },
  { reason: "This member is already excluded.",
    change: ({ detail, target }) => { detail.run.disabledNodeIds = [target.id]; } },
  { reason: "Skipping this member would leave insufficient review coverage.",
    change: ({ detail, target }) => {
      detail.run.disabledNodeIds = detail.version!.graph.nodes
        .filter(node => node.id !== target.id && (node.kind === "check" || node.kind === "persona"))
        .map(node => node.id);
    } },
  { reason: "This member has an unresolved finding.",
    change: ({ detail, target }) => {
      detail.attempts.push(attempt(target.id, { id: "previous-finding", submissionId: "earlier-round",
        output: { slot: "test", status: "failed", command: ["fake-check"], exitCode: 1, output: "", truncatedBytes: 0, note: "The check failed." } }));
    } },
  { reason: "The repair round limit leaves no budget for this rerun.",
    change: ({ detail, submission }) => {
      detail.run.maxRepairRounds = detail.summary.maxRepairRounds = WORKFLOW_LIMITS.repairRoundsMax;
      submission.round = detail.summary.round = WORKFLOW_LIMITS.repairRoundsMax + 1;
    } },
];

for (const { reason, scenario, change } of unavailabilityCases) {
  test(`scoped rerun refusal reaches the dashboard and headless ledger: ${reason}${scenario ? ` (${scenario})` : ""}`, () => {
    const stop = scopedCommandStop();
    const { detail, session } = stop;
    const facts = { publishable: false, canMessage: false, stageLedger: true };
    const skipOffered = () => workflowAttentionMoves(detail, facts).some(move => move.request?.action === "skip-stage");
    assert.equal(skipOffered(), true, "the unchanged fixture can skip");
    change(stop);
    assert.deepEqual(stageExceptionDecision(detail), { unavailable: reason });
    assert.equal(skipOffered(), false);

    const [item] = foldAttention({ sessions: [session], ensembles: [], reviews: [], workflowRuns: [detail.summary] }).items;
    assert.ok(item?.kind === "workflow_run");
    const reader = { readCommandOutput: () => null };
    const dashboard = projectInboxStageLedger(reader, detail, "operator")!;
    const headless = projectInboxStageLedger(reader, detail, "session")!;
    const html = renderToStaticMarkup(<WorkflowRunContent item={item} subject={{ name: session.name, colorId: null }}
      ledger={dashboard} moves={workflowAttentionMoves(detail, facts)} onOpenRun={() => {}} onOpenSession={() => {}} onLeave={() => {}} onDismiss={() => {}} />);
    const message = `Skip unavailable · ${reason}`;
    assert.ok(html.includes(message));
    assert.doesNotMatch(html, /<button[^>]*>Skip .* and rerun<\/button>/);
    assert.ok(stageLedgerText(headless).some(line => line.value === message));
  });
}

test("the repair budget counts repairs, not rounds, and marks a spent budget", () => {
  const detail = ladderDetail("changes");
  detail.summary.attention = { need: "hard", since: 1, cause: "out of rounds", stopKey: "budget" };
  const session = mkSession({ state: "idle" });
  detail.summary.sessionId = session.id;
  const render = (round: number, maxRepairRounds: number) => {
    Object.assign(detail.summary, { round, maxRepairRounds });
    const [item] = foldAttention({ sessions: [session], ensembles: [], reviews: [], workflowRuns: [detail.summary] }).items;
    assert.ok(item?.kind === "workflow_run");
    return renderToStaticMarkup(<WorkflowRunContent item={item} subject={{ name: session.name, colorId: null }}
      moves={[]} onOpenRun={() => {}} onOpenSession={() => {}} onDismiss={() => {}} onLeave={() => {}} />);
  };
  for (const [round, max, words, marks, spent] of [
    [1, 5, "0 of 5 repairs used", 0, false],
    [4, 3, "3 of 3 repairs used", 3, true],
    [2, 1, "1 of 1 repair used", 1, true],
  ] as const) {
    const html = render(round, max);
    assert.ok(html.includes(`<strong>Round ${round}</strong>`) && html.includes(words), words);
    assert.equal(html.match(/class="is-used"/g)?.length ?? 0, marks);
    assert.equal(html.includes("is-spent"), spent);
  }
});

test("a stage bar takes the tone of what still needs attention in it", () => {
  const tone = (...tones: Parameters<typeof stageTone>[0][number]["tone"][]) => stageTone(tones.map(value => ({ tone: value })));
  assert.equal(tone("passed", "failed", "waiting"), "failed");
  assert.equal(tone("passed", "running"), "running");
  assert.equal(tone("passed", "waiting"), "waiting");
  assert.equal(tone("passed", "skipped"), "passed");
  assert.equal(tone("skipped"), "skipped");
  assert.equal(tone(), "waiting");
});

test("only a single plain recovery move is the solid button, and it takes no shortcut", () => {
  const detail = ladderDetail("changes");
  detail.summary.attention = { need: "hard", since: 1, cause: "Stopped", stopKey: "lone" };
  const session = mkSession({ state: "idle" });
  detail.summary.sessionId = session.id;
  const [item] = foldAttention({ sessions: [session], ensembles: [], reviews: [], workflowRuns: [detail.summary] }).items;
  assert.ok(item?.kind === "workflow_run");
  const ledger = workflowStageLedger(detail, { redact: String, readArtifact: () => ({ state: "unavailable" }) })!;
  const move = (id: string, over: Partial<WorkflowAttentionMove> = {}): WorkflowAttentionMove =>
    ({ id, label: `Move ${id}`, request: null, input: null, link: null, mode: "session", ...over });
  const retry = move("retry");
  const link = move("trust", { link: "#/settings/trust" });
  const evidence = move("fresh", { input: "evidence-packet" });
  const publish = move("cancel-and-publish");
  const next = move("next", { label: "Start next round", nextRound: 2 });
  for (const [name, moves, solid] of [
    ["one plain move", [retry], ["Move retry"]],
    ["one grant", [move("grant", { input: "grant-count" })], ["Move grant"]],
    ["one link", [link], []],
    ["one evidence packet", [evidence], []],
    ["cancel and publish alone", [publish], []],
    ["one plain move beside cancel and publish", [publish, retry], ["Move retry"]],
    ["two plain moves", [retry, move("continue")], []],
    ["a plain move beside a link", [retry, link], []],
    ["a next round alone", [next], ["Start next round"]],
    ["a next round beside one plain move", [retry, next], ["Start next round"]],
  ] satisfies [string, WorkflowAttentionMove[], string[]][]) {
    const html = renderToStaticMarkup(<WorkflowRunContent item={item} subject={{ name: session.name, colorId: null }}
      moves={moves} ledger={ledger} onOpenRun={() => {}} onOpenSession={() => {}} onDismiss={() => {}} onLeave={() => {}} />);
    const primary = [...html.matchAll(/<(?:button|a)[^>]*class="[^"]*btn-primary[^"]*"[^>]*>([^<]*)</g)].map(match => match[1]!.trim());
    assert.deepEqual(primary, solid, name);
    // Cmd+Enter belongs to the next round, never to a move that only looks like the way forward.
    assert.equal(html.includes("aria-keyshortcuts"), moves.includes(next), name);
  }
  // Cancel and publish sits among the moves, with or without the ledger, and never becomes the solid one.
  const plain = renderToStaticMarkup(<WorkflowRunContent item={item} subject={{ name: session.name, colorId: null }}
    moves={[publish]} onOpenRun={() => {}} onOpenSession={() => {}} onDismiss={() => {}} onLeave={() => {}} />);
  assert.match(plain, /class="btn"[^>]*>Move cancel-and-publish</);
  assert.doesNotMatch(plain, /btn-primary/);
});

test("every action sits in the stop panel, in one order, with the default first", () => {
  const detail = ladderDetail("changes");
  detail.summary.attention = { need: "hard", since: 1, cause: "Stopped", stopKey: "order" };
  const session = mkSession({ state: "idle" });
  detail.summary.sessionId = session.id;
  const [item] = foldAttention({ sessions: [session], ensembles: [], reviews: [], workflowRuns: [detail.summary] }).items;
  assert.ok(item?.kind === "workflow_run");
  const ledger = workflowStageLedger(detail, { redact: String, readArtifact: () => ({ state: "unavailable" }) })!;
  const move = (id: string, label: string, over: Partial<WorkflowAttentionMove> = {}): WorkflowAttentionMove =>
    ({ id, label, request: null, input: null, link: null, mode: "session", ...over });
  const retry = move("retry", "Retry the failed call");
  const skip = move("skip", "Skip Lint and rerun", { skipStage: { nodeId: LADDER_NODE.evidence, round: 2 }, explanation: "Reduced coverage." });
  const cancel = move("cancel-and-publish", "Cancel and open PR");
  const next = move("next", "Start next round", { nextRound: 2, explanation: "Spends one repair round." });
  const message = (kind: "continue" | "push", label: string) => move(kind, label, { explanation: `Asks for ${kind}.` });
  const render = (moves: WorkflowAttentionMove[], evidence: typeof ledger | "loading" | undefined) => renderToStaticMarkup(
    <WorkflowRunContent item={item} subject={{ name: session.name, colorId: null }} moves={moves} ledger={evidence}
      onOpenRun={() => {}} onOpenSession={() => {}} onDismiss={() => {}} onLeave={() => {}}
      rules={{ onRemindLater: async () => null, onShowNow: async () => null }} />);
  // The header's Open session is not one of the run's actions.
  const buttons = (html: string) => [...html.replace(/<header class="inbox-head">.*?<\/header>/s, "").matchAll(/<button[^>]*>([^<]*)/g)]
    .map(match => match[1]!.trim());
  const aside = ["Open run", "Remind me later ▾", "Dismiss"];

  // The daemon's order does not matter: the default leads and ending the review comes last.
  const busy = render([cancel, skip, retry, next], ledger);
  assert.deepEqual(buttons(busy), ["Start next round", "Retry the failed call", "Skip Lint and rerun", "Cancel and open PR", ...aside]);
  const [panel, below] = busy.split('aria-label="Stage progress"');
  assert.equal(buttons(panel!).length, 7);
  assert.deepEqual(buttons(below!), []);
  // The cost of a one-click skip is printed, not left to a tooltip.
  assert.match(panel!, /<strong>Skip Lint and rerun:<\/strong> Reduced coverage\./);

  // So is ending the review, whatever its label sounds like and with or without the ledger.
  for (const label of ["Cancel and open PR", "Tell it to open a PR"]) {
    for (const evidence of [ledger, undefined]) {
      const html = render([retry, { ...cancel, label }], evidence);
      assert.ok(html.includes(`<strong>${label}:</strong> Ends workflow review and hands publication to the session.</p>`), label);
    }
  }
  assert.doesNotMatch(render([{ ...cancel, label: "Cancel run" }], ledger), /hands publication/);

  assert.deepEqual(buttons(render([cancel, retry], undefined)), ["Retry the failed call", "Cancel and open PR", ...aside]);
  // While details load, what does not depend on them stays in reach.
  assert.deepEqual(buttons(render([], "loading")), aside);

  // A lone message to the session says what it will do; two equal choices have no default to explain.
  assert.match(render([message("continue", "Continue")], ledger), /<p>Asks for continue\.<\/p>/);
  assert.doesNotMatch(render([message("continue", "Continue"), message("push", "Tell it to push")], ledger), /<p>Asks for/);
});

test("the ledger lists failures and offered skips in full and folds the rest by tone, in a fixed order", () => {
  const member = (name: string, tone: WorkflowLedgerMember["tone"], over: Partial<WorkflowLedgerMember> = {}): WorkflowLedgerMember => ({
    nodeId: name, name, status: `${name} status`, tone, attempt: null, slot: null, workingDirectory: null,
    carriedFrom: null, sourceSubmissionId: null, skipReason: null, failure: null, ...over,
  });
  const ledger: WorkflowStageLedger = {
    stopKey: "folds", revision: 1, phase: "persona_review", cause: "Stopped", repository: null, exclusions: [],
    progress: { completed: 1, total: 2, current: 1 },
    stages: [
      { name: "Checks", status: "All passed", members: [member("Lint", "passed"), member("Types", "passed")] },
      { name: "Judges", status: "Blocked", members: [
        member("Later", "waiting"), member("Off", "skipped"), member("Held", "stopped"), member("Active", "running"),
        member("Broken", "failed", { failure: {
          reason: "judge_finding", description: "Broken found a gap", nextStep: "Close the gap", timeoutMs: null, exitCode: null, verdict: "fail",
          attribution: "current_attempt", evidence: { state: "unavailable", excerpt: null, truncated: false }, artifacts: [],
        } }),
        // No failure of its own: only the offered skip keeps it out of a fold.
        member("Optional", "stopped"),
      ] },
    ],
    unplaced: [member("Detached", "passed")],
  };
  const skip: WorkflowAttentionMove = { id: "skip", label: "Skip Optional and rerun", request: null, input: null, link: null,
    mode: "session", skipStage: { nodeId: "Optional", round: 2 }, explanation: "Skips Optional" };
  const render = (moves: WorkflowAttentionMove[]) => {
    const html = renderToStaticMarkup(<StageLedger ledger={ledger} budget={null} skips={moves} />);
    assert.doesNotMatch(html, /<button/, "the stage ledger offers no action of its own");
    const text = (part: string) => part.replace(/<span[^>]*class="tt-desc"[^>]*>[^<]*<\/span>/g, "").replace(/<[^>]+>/g, "");
    const folds = [...html.matchAll(/<details class="workflow-fold"><summary[^>]*>(.*?)<\/summary>.*?<ul>(.*?)<\/ul><\/details>/gs)];
    return {
      findings: [.../<ul class="workflow-findings">.*?(?=<details class="workflow-fold")/s.exec(html)![0]
        .matchAll(/<div class="workflow-finding-head">.*?<strong>([^<]+)<\/strong>/gs)].map(match => match[1]),
      folds: folds.map(([, summary]) => text(summary!)),
      folded: folds.map(([, , list]) => [...list!.matchAll(/<li>/g)].length),
      open: /<details[^>]* open/.test(html),
    };
  };
  assert.deepEqual(render([skip]), {
    findings: ["Broken", "Optional"],
    folds: ["1 runningActive", "1 stoppedHeld", "3 passedLint, Types, Detached", "1 skippedOff", "1 waitingLater"],
    folded: [1, 1, 3, 1, 1],
    open: false,
  });
  // Without the offer, the same member folds with its tone.
  const without = render([]);
  assert.deepEqual(without.findings, ["Broken"]);
  assert.equal(without.folds[1], "2 stoppedHeld, Optional");
});
