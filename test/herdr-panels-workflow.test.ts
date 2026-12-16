import assert from "node:assert/strict";
import test from "node:test";

import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS, SHARED } from "../src/server/herdr-panels/names.ts";
import type { WorkflowRunBoard } from "../src/shared/workflow-run-board.ts";
import { workflowRunBoard } from "../src/shared/workflow-run-board.ts";
import type { WorkflowRunDetail } from "../src/shared/workflow.ts";
import { failed, json, loadPanel, settle, type DaemonRequest, type ExecHandler } from "./helpers/herdr-panels-harness.ts";
import { LADDER_NODE, ladderDetail, submission } from "./helpers/workflow-ladder.ts";
import { withWorkflowRecovery } from "./helpers/workflow-recovery.ts";

const workflow = panelMods().find((m) => m.name === PANEL_MODS.workflow)!;

/** A run blocked on round 2 because one reviewer ran out of infrastructure retries; round 1 asked for changes. */
function blockedBoard(): WorkflowRunBoard {
  const detail: WorkflowRunDetail = ladderDetail("reviewing");
  const first = submission({ id: "round-1", round: 1, status: "completed" });
  const earlier = detail.attempts.map((a) => ({
    ...a, id: a.id + "-r1", submissionId: first.id, state: "completed" as const,
    ...(a.nodeId === LADDER_NODE.docs ? { verdict: { ...(a.verdict as object), verdict: "fail", summary: "Docs are missing." } as never } : {}),
  }));
  detail.summary = { ...detail.summary, status: "blocked", phase: "infrastructure_error" };
  detail.run = { ...detail.run, status: "blocked", currentPhase: "infrastructure_error" };
  detail.submissions = [first, ...detail.submissions.map((s) => ({ ...s, status: "failed" as const }))];
  detail.attempts = [...earlier, ...detail.attempts.map((a) => a.nodeId === LADDER_NODE.evidence
    ? { ...a, state: "error" as const, verdict: null, error: "provider timed out", commandArtifacts: [] }
    : a.nodeId === LADDER_NODE.test
      ? { ...a, commandArtifacts: [{ id: "art-1", kind: "stdout" as const, availability: "retained" as const, retainedBytes: 4, observedBytes: 4, droppedBytes: 0, sha256: "x", captureState: "complete" as const, unavailableReason: null }] }
      : a)];
  return workflowRunBoard(withWorkflowRecovery(detail));
}

const TARGET = { runId: "run", taskId: "t1", title: "Fix the login", terminal: "t7", session: null };

function daemon(board: WorkflowRunBoard, calls: DaemonRequest[], extra: ExecHandler = () => undefined): ExecHandler {
  return (request) => {
    calls.push(request);
    if (request.path === "/dispatch/workflow-runs/run/board") return json(board);
    return extra(request);
  };
}

async function open(board = blockedBoard(), options: { extra?: ExecHandler; panes?: Array<Record<string, unknown>>; shared?: Map<string, unknown> } = {}) {
  const calls: DaemonRequest[] = [];
  const p = loadPanel(workflow, {
    props: TARGET,
    exec: daemon(board, calls, options.extra),
    panes: options.panes ?? [{ pane: "p-board", terminal: null, mod: PANEL_MODS.workflow, tab: "tab", focused: true }],
    shared: options.shared,
  });
  await settle();
  p.render();
  return { p, calls, board };
}

const stepIndex = (board: WorkflowRunBoard, nodeId: string) => {
  const round = board.rounds.at(-1)!;
  for (const [s, stage] of round.stages.entries()) {
    const n = stage.steps.findIndex((step) => step.nodeId === nodeId);
    if (n >= 0) return { stage: s, step: n };
  }
  throw new Error("no such step");
};

/** The tree line the board draws for a step, by its position in the latest round. */
function lineFor(p: Awaited<ReturnType<typeof open>>["p"], board: WorkflowRunBoard, nodeId: string): string {
  const { helpers } = p;
  const at = stepIndex(board, nodeId);
  const round = board.rounds.at(-1)!;
  const stage = (helpers.pipelineStages(round.stages, round.current) as Array<{ step: number | null }>)[at.stage]!;
  // A stage that is its one step is that step's row; otherwise the step has a row of its own.
  return "line-board-" + at.stage + (stage.step === at.step ? "" : "-" + at.step);
}

test("the board reads the run's view model with the token, then names its pane and records it under the run", async () => {
  const shared = new Map<string, unknown>();
  const { p, calls } = await open(blockedBoard(), { shared });
  assert.deepEqual(calls.map((c) => [c.method, c.path, c.tokenFile !== null]), [["GET", "/dispatch/workflow-runs/run/board", true]]);
  assert.deepEqual(shared.get(SHARED.boards), { run: "p-board" });
  assert.deepEqual(p.ran, [["pane.rename", { pane: "p-board", name: "Workflow · Fix the login" }]]);
});

test("the header says the Workflow, why it is blocked and the round out of its budget", async () => {
  const { p, board } = await open();
  const texts = p.texts();
  assert.ok(texts.includes(board.workflow));
  assert.ok(texts.includes(board.statusLine));
  assert.match(board.statusLine, /^Blocked: /);
  assert.ok(texts.includes("Round 2 of 5"));
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("meter-")), ["meter-0", "meter-1", "meter-2", "meter-3", "meter-4"]);
});

test("the grid has a column per round and a segmented cell per stage, one segment per parallel step", async () => {
  const { p, board } = await open();
  assert.deepEqual(p.drawn.filter((id) => /^grid-round-\d+$/.test(id)), ["grid-round-0", "grid-round-1"]);
  assert.ok(p.texts().includes("R1") && p.texts().includes("R2"));
  const reviewers = board.rounds.at(-1)!.stages[2]!.steps.length;
  assert.equal(p.drawn.filter((id) => id.startsWith("seg-1-2-")).length, reviewers);
  const { helpers } = p;
  assert.deepEqual(helpers.gridCell(board.rounds[0], 2).segments, board.rounds[0]!.stages[2]!.steps.map((s) => s.tone));
  assert.equal(helpers.gridCell({ stages: [] }, 0), null, "a round that ran no such stage draws a dash");
});

test("the board shows the latest round's tree until the person picks another round", async () => {
  const { p } = await open();
  assert.ok(p.texts().includes("ROUND 2 · NOW"));
  p.handlers.get("grid-round-0")!({}, p.cx);
  p.render();
  assert.ok(p.texts().includes("ROUND 1"));
  assert.ok(p.texts().includes("Changes requested"), "round 1's reviewer verdict is drawn as it was");
});

test("choosing an errored step shows its error and Rerun step, which retries that step's attempt", async () => {
  const { p, calls, board } = await open(blockedBoard(), { extra: (r) => (r.path.endsWith("/retry") ? json({ run: {} }) : undefined) });
  p.handlers.get(lineFor(p, board, LADDER_NODE.evidence))!({}, p.cx);
  p.render();
  assert.ok(p.texts().includes("provider timed out"));
  assert.ok(p.drawn.includes("rerun-step"));
  p.handlers.get("rerun-step")!({}, p.cx);
  await settle();
  const retry = calls.find((c) => c.path === "/api/workflow-runs/run/retry")!;
  assert.equal(retry.tokenFile, null, "an operator call carries no token");
  assert.equal(retry.body!.nodeAttemptId, `attempt-${LADDER_NODE.evidence}`);
  assert.match(String(retry.body!.requestId), /^herdr-rerun-/);
  assert.deepEqual(p.notified.map((n) => n.title), ["Rerunning the step"]);
});

test("a passing step offers no rerun, and a history round's errored step would not either", async () => {
  const { p, board } = await open();
  p.handlers.get(lineFor(p, board, LADDER_NODE.risk))!({}, p.cx);
  p.render();
  assert.equal(p.drawn.includes("rerun-step"), false);
  assert.ok(board.rounds[0]!.stages.flatMap((s) => s.steps).every((s) => !s.rerun));
});

test("a check's step reads the end of its output once, in the terminal font", async () => {
  const { p, calls, board } = await open(blockedBoard(), {
    extra: (r) => (r.path.includes("/tail?") ? json({ artifact: { id: "art-1" }, text: "1 failing\nexpected 2", truncated: true }) : undefined),
  });
  p.handlers.get(lineFor(p, board, LADDER_NODE.test))!({}, p.cx);
  await settle();
  p.render();
  const tails = calls.filter((c) => c.path.includes("/tail?"));
  assert.deepEqual(tails.map((c) => [c.path, c.tokenFile !== null]),
    [[`/dispatch/workflow-runs/run/attempts/attempt-${LADDER_NODE.test}/tail?artifact=art-1&lines=40`, true]]);
  assert.ok(p.texts().includes("1 failing\nexpected 2"));
  assert.ok(p.texts().includes("Last lines of stdout"));
  p.tick();
  await settle();
  assert.equal(calls.filter((c) => c.path.includes("/tail?")).length, 1, "the poll does not read the same output again");
});

test("the foot offers what the daemon offers: Retry run here, never Grant rounds the run does not need", async () => {
  const { p } = await open();
  assert.ok(p.drawn.includes("action-retry"));
  assert.ok(p.drawn.includes("action-open"));
  assert.equal(p.drawn.includes("action-grant"), false);
  const { helpers } = p;
  const offered = (actions: Record<string, unknown>, target: Record<string, unknown> | null) =>
    helpers.runActions({ actions }, target).map((a: { label: string }) => a.label);
  assert.deepEqual(offered({ retry: false, grantRounds: 2, cancel: true }, { terminal: null, session: "s1" }), ["Grant 2 rounds", "Open session", "Cancel run"]);
  assert.deepEqual(offered({ retry: false, grantRounds: 1, cancel: false }, null), ["Grant 1 round"]);
});

test("Retry run, Grant rounds and Cancel send the dashboard's bodies; Cancel asks once more first", async () => {
  const board = { ...blockedBoard(), actions: { retry: true, grantRounds: 3, cancel: true } };
  const { p, calls } = await open(board, { extra: () => json({ run: {} }) });
  p.handlers.get("action-retry")!({}, p.cx);
  await settle();
  p.handlers.get("action-grant")!({}, p.cx);
  await settle();
  p.render();
  p.handlers.get("action-cancel")!({}, p.cx);
  p.render();
  assert.ok(p.texts().includes("Cancel the run? Its work so far is kept."));
  assert.equal(calls.some((c) => c.path.endsWith("/cancel")), false, "nothing is cancelled on the first press");
  p.handlers.get("cancel-no")!({}, p.cx);
  p.render();
  assert.ok(p.drawn.includes("action-cancel"), "Keep it goes back to the actions");
  p.handlers.get("action-cancel")!({}, p.cx);
  p.render();
  p.handlers.get("cancel-yes")!({}, p.cx);
  await settle();
  const posts = calls.filter((c) => c.method === "POST").map((c) => [c.path, Object.keys(c.body!).sort()]);
  assert.deepEqual(posts, [
    ["/api/workflow-runs/run/retry", ["requestId"]],
    ["/api/workflow-runs/run/grant-rounds", ["requestId", "rounds"]],
    ["/api/workflow-runs/run/cancel", ["requestId"]],
  ]);
  assert.equal(calls.find((c) => c.path.endsWith("/grant-rounds"))!.body!.rounds, 3);
});

test("Open session focuses the worker's terminal here, else asks the daemon to bring the session forward", async () => {
  const { p } = await open();
  p.handlers.get("action-open")!({}, p.cx);
  assert.deepEqual(p.ran.at(-1), ["pane.focus", { terminal: "t7" }]);

  const calls: DaemonRequest[] = [];
  const away = loadPanel(workflow, { props: { ...TARGET, terminal: null, session: "s9" }, exec: daemon(blockedBoard(), calls, () => json({ ok: true })) });
  await settle();
  away.render();
  away.handlers.get("action-open")!({}, away.cx);
  await settle();
  assert.deepEqual(calls.filter((c) => c.method === "POST").map((c) => [c.path, c.tokenFile]), [["/api/sessions/s9/focus", null]]);
});

test("a refused action says why", async () => {
  const { p } = await open(blockedBoard(), { extra: (r) => (r.method === "POST" ? failed("other", "Manual retry is available only for an exhausted infrastructure attempt") : undefined) });
  p.handlers.get("action-retry")!({}, p.cx);
  await settle();
  assert.deepEqual(p.notified.map((n) => [n.title, n.body]), [["Couldn't change the run", "Manual retry is available only for an exhausted infrastructure attempt"]]);
});

test("the board polls while the window shows and not while it is hidden", async () => {
  const { p, calls } = await open();
  assert.deepEqual(p.intervals.map((i) => i.ms), [2000]);
  p.tick();
  await settle();
  assert.equal(calls.filter((c) => c.path.endsWith("/board")).length, 2);
  p.setVisible(false);
  p.tick();
  await settle();
  assert.equal(calls.filter((c) => c.path.endsWith("/board")).length, 2, "a hidden window is not polled");
});

test("an older daemon, a removed run and Headless mode off each say what to do", async () => {
  const say = async (reply: ReturnType<typeof json>) => {
    const p = loadPanel(workflow, { props: TARGET, exec: () => reply });
    await settle();
    p.render();
    return p.texts();
  };
  assert.ok((await say({ code: 0, stdout: "<html></html>\n404" })).includes("Update Mission Control to use this here."));
  assert.ok((await say({ code: 0, stdout: JSON.stringify({ error: "no such workflow run", code: "workflow_run_not_found" }) + "\n404" })).includes("no such workflow run"));
  assert.ok((await say(failed("preview-off", "This feature is disabled."))).includes("Headless mode is off."));
});

test("a pane opened without a run says so and reads nothing; a check run starts no work", async () => {
  const calls: DaemonRequest[] = [];
  const empty = loadPanel(workflow, { props: {}, exec: (r) => (calls.push(r), undefined) });
  await settle();
  empty.render();
  assert.ok(empty.texts().includes("This pane has no workflow run to show."));
  assert.equal(calls.length, 0);
  const checked = loadPanel(workflow, { props: TARGET, checking: true, exec: (r) => (calls.push(r), undefined) });
  await settle();
  assert.deepEqual(checked.intervals, []);
  assert.equal(calls.length, 0);
});

test("the pane it is: the focused unclaimed board pane, else the only unclaimed one", () => {
  const { helpers } = loadPanel(workflow, { props: {}, checking: true });
  const pane = (id: string, focused = false) => ({ pane: id, mod: PANEL_MODS.workflow, focused });
  assert.equal(helpers.ownPane([pane("a"), pane("b", true)], {}), "b");
  assert.equal(helpers.ownPane([pane("a"), pane("b", true)], { other: "b" }), "a");
  assert.equal(helpers.ownPane([pane("a"), pane("b")], {}), null, "two unclaimed and none focused cannot be told apart");
  assert.equal(helpers.ownPane([{ pane: "t", mod: undefined, focused: true }], {}), null, "a terminal pane is never a board");
});
