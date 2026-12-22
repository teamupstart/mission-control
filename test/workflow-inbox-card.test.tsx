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
        onOpenRun={() => {}} onDismiss={() => {}} onLeave={() => {}}
        rules={{ onRemindLater: async () => null, onShowNow: async () => null }} />,
    );
    const html = render(true);
    for (const label of [...labels, session.name, "api", "Stopped", "Remind me later", "Dismiss", "Open run"]) {
      assert.ok(html.includes(label), label);
    }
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
    moves={moves} ledger={ledger} onOpenRun={() => {}} onDismiss={() => {}} onLeave={() => {}} />);
  assert.match(html, /Stage progress.*Test Evidence Auditor.*Changes requested.*Failure evidence/s);
  assert.match(html, /More/);
  assert.doesNotMatch(html, /Skip judge|data-dialog-default/);
  assert.doesNotMatch(html, /Judge needs a repair decision/);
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
      moves={[]} ledger={evidence} onOpenRun={() => {}} onDismiss={() => {}} onLeave={() => {}} />,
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
      moves={[]} ledger={ledger} onOpenRun={() => {}} onDismiss={() => {}} onLeave={() => {}} />);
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
    moves={moves} ledger={ledger} onOpenRun={() => {}} onDismiss={() => {}} onLeave={() => {}} />);
  assert.match(html, /<footer[^>]*>.*Open run.*aria-keyshortcuts="Meta\+Enter Control\+Enter"[^>]*>Start next round<\/button>.*<\/footer>/s);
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
      ledger={dashboard} moves={workflowAttentionMoves(detail, facts)} onOpenRun={() => {}} onLeave={() => {}} onDismiss={() => {}} />);
    const message = `Skip unavailable · ${reason}`;
    assert.ok(html.includes(message));
    assert.doesNotMatch(html, /<button[^>]*>Skip .* and rerun<\/button>/);
    assert.ok(stageLedgerText(headless).some(line => line.value === message));
  });
}
