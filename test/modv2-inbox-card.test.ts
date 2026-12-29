import assert from "node:assert/strict";
import test from "node:test";
import { spansText } from "../src/mod/pane/roles.ts";
import type { HomeDispatchStage } from "../src/shared/home-dispatch.ts";
import type { WorkflowStageLedger } from "../src/shared/workflow-stage-ledger.ts";
import { backlogCard, cardColumns, historyLine, needsYouCard, nextRunLabel, prFailuresLine, residentCard, residentStatus, roundsLine, sessionCard, shortFailureName, stageBar, type InboxCard } from "../src/modv2/hooks/inbox-card.ts";
import { item, resident, run } from "./helpers/modv2-inbox-fixtures.ts";

/** A card as a person reads it: the heading, then each line. */
const read = (card: InboxCard): string[] => [spansText(card.heading), ...card.lines.map((line) => spansText(line))];

const STAGES: HomeDispatchStage[] = [
  { name: "Checks", tone: "passed" },
  { name: "Review", tone: "running" },
  { name: "Ship", tone: "waiting" },
];

test("A backlog card says whether autopilot will start it, with its place in the queue", () => {
  const on = backlogCard(item({ taskId: "next", title: "headless-banner", state: "queued", queuePosition: 2, model: "Opus 4.8", runtime: null }), 60);
  assert.deepEqual(read(on), ["◌ headless-banner", "ship · Opus 4.8", "autopilot on · #2"]);
  assert.equal(on.key, "backlog:next");
  assert.equal(on.lines[1]?.[0]?.role, "ready");

  const off = backlogCard(item({ taskId: "parked", title: "parked-idea", state: "shelved", queuePosition: 3, runtime: null, repoName: "other", inThisRepo: false }), 60);
  assert.deepEqual(read(off), ["◌ parked-idea", "ship · Claude Code · other", "autopilot off"], "a parked task has no place in the queue");
  assert.equal(off.lines[1]?.[0]?.role, "meta");
});

test("A session card reads name, then type · model · elapsed, then its stages, then its repair rounds", () => {
  const card = sessionCard(
    item({ taskId: "fix", title: "fix-auth-bug", model: "Opus 4.8", elapsedMs: 12 * 60_000, run: run({ slug: "general-review", step: 2, of: 3, stages: STAGES, stageIndex: 1 }) }),
    60,
  );
  const [heading, facts, workflow, rounds] = read(card);
  assert.equal(heading, "● fix-auth-bug");
  assert.equal(facts, "ship · Opus 4.8 · 12m");
  assert.ok(workflow?.startsWith("general-review  █"), workflow);
  assert.ok(workflow?.endsWith("  Review 2/3"), workflow);
  assert.equal(rounds, "rounds ●●○ R2/3");
  assert.equal(card.key, "session:fix");
  assert.equal(card.attention, false);
});

test("Every card line fits inside the card's border at the pane's width", () => {
  for (const columns of [30, 48, 80]) {
    const card = sessionCard(
      item({ taskId: "t", title: "a".repeat(200), model: "Sonnet 5", elapsedMs: 90 * 60_000, run: run({ slug: "a-very-long-workflow-name", stages: [...STAGES, ...STAGES], stageIndex: 3, step: 1, of: 2 }) }),
      columns,
    );
    for (const line of read(card)) assert.ok(line.length <= cardColumns(columns), `${columns}: "${line}" is ${line.length} wide`);
  }
});

test("A card falls back to the agent when no model is known, and names another repository", () => {
  const [, facts] = read(sessionCard(item({ taskId: "t", agent: "codex", inThisRepo: false, repoName: "api" }), 60));
  assert.equal(facts, "ship · Codex · api");
});

test("The stage bar draws one segment per stage, stretched to fill, in the tone's glyph", () => {
  const bar = stageBar(STAGES, 1, 40);
  const segments = bar.filter((part) => /[█▓░▒╳]/.test(part.text));
  assert.deepEqual(segments.map((part) => part.text[0]), ["█", "▓", "░"]);
  assert.deepEqual(segments.map((part) => part.role), ["ready", "running", "meta"]);
  assert.ok(new Set(segments.map((part) => part.text.length)).size === 1, "every stage is as wide as the others");
  assert.ok(spansText(bar).length <= 40);
});

test("A failed stage is marked in words as well as colour, and a settled run names its last stage", () => {
  const failed = stageBar([{ name: "Checks", tone: "passed" }, { name: "Review", tone: "failed" }], 1, 40);
  assert.ok(spansText(failed).endsWith("Review ✗ 2/2"));
  assert.ok(failed.some((part) => part.text.startsWith("╳") && part.role === "blocked"));
  assert.ok(spansText(stageBar(STAGES.map((stage) => ({ ...stage, tone: "passed" as const })), null, 40)).endsWith("Ship 3/3"));
});

test("Too narrow for both, the bar keeps a column a stage and the caption gives way", () => {
  const bar = stageBar(STAGES, 1, 9);
  assert.ok(spansText(bar).length <= 9, spansText(bar));
  assert.ok(spansText(bar).startsWith("█ ▓ ░"));
});

test("Repair rounds fill one dot per round spent, and say so when none are left", () => {
  assert.equal(roundsLine({ step: null, of: null }), null, "a run that allows no repairs has no rounds line");
  assert.equal(spansText(roundsLine({ step: null, of: 3 })!), "rounds ○○○ R0/3");
  // A spent budget is a warning only when the card has a fix the person can run.
  const grant = { id: "grant-rounds", role: "primary" as const, label: "Grant 2 more rounds", explanation: "x", confirmation: null, runnable: true, requestId: "r" };
  const spent = roundsLine({ step: 3, of: 3, fixes: [grant] }, true)!;
  assert.equal(spansText(spent), "rounds ●●● R3/3 · no repairs left");
  assert.ok(spent.some((part) => part.text.includes("no repairs left") && part.role === "waiting"));
  assert.equal(spansText(roundsLine({ step: 3, of: 3 }, true)!), "rounds ●●● R3/3", "no fix to run: nothing to warn about");
  assert.equal(spansText(roundsLine({ step: 3, of: 3, fixes: [{ ...grant, runnable: false, requestId: undefined, reason: "needs the dashboard" }] }, true)!), "rounds ●●● R3/3", "a dashboard-only fix is no runnable fix");
  assert.equal(spansText(roundsLine({ step: 3, of: 3, status: "cancelled" }, true)!), "rounds ●●● R3/3 · cancelled", "an ended run shows its result");
  assert.equal(spansText(roundsLine({ step: 3, of: 3, status: "completed", fixes: [] }, true)!), "rounds ●●● R3/3 · completed");
});

test("Rounds drawn from the daemon's figures match the dashboard's count and add no arithmetic of the pane's own", () => {
  const figures = (used: number, allowed: number, actionable = false) =>
    ({ used, allowed, left: Math.max(0, allowed + 1 - used), spent: used > allowed, actionable: used > allowed && actionable });
  // Round 16 of 15 is the spent run: the dashboard reads R16/15, and so does the card (not R15/15).
  assert.equal(spansText(roundsLine({ step: 15, of: 15, status: "blocked", rounds: figures(16, 15, true) })!), "rounds R16/15 · no repairs left");
  assert.equal(spansText(roundsLine({ step: 3, of: 3, status: "blocked", rounds: figures(4, 3, true) })!), "rounds ●●● R4/3 · no repairs left");
  // Round 15 of 15 still has one repair left: it is not the warning the old clamp made of it.
  assert.equal(spansText(roundsLine({ step: 15, of: 15, status: "running", rounds: figures(15, 15) })!), "rounds R15/15");
  assert.equal(spansText(roundsLine({ step: 2, of: 3, status: "running", rounds: figures(2, 3) })!), "rounds ●●○ R2/3");
  // Spent but nothing to run here, so nothing to warn about; an ended run says how it ended.
  assert.equal(spansText(roundsLine({ step: 3, of: 3, status: "blocked", rounds: figures(4, 3) })!), "rounds ●●● R4/3");
  assert.equal(spansText(roundsLine({ step: 3, of: 3, status: "cancelled", rounds: figures(4, 3) })!), "rounds ●●● R4/3 · cancelled");
  // A long budget is a number, a short one dots.
  assert.equal(spansText(roundsLine({ step: 9, of: 8, status: "running", rounds: figures(3, 8) })!), "rounds ●●●○○○○○ R3/8");
  assert.equal(spansText(roundsLine({ step: 9, of: 9, status: "running", rounds: figures(3, 9) })!), "rounds R3/9");
});

test("A task whose new workflow has not started says so, and the replaced one is a single history line", () => {
  const card = sessionCard(
    item({
      taskId: "t", title: "fix-auth-bug",
      workflow: { workflowId: "w2", slug: "general-review", version: 1, state: "waiting" },
      history: { slug: "no-mistakes-review", version: 3, outcome: "replaced", round: 15, checks: [{ name: "lint", state: "passed" }, { name: "types", state: "failed" }] },
    }),
    80,
  );
  const lines = read(card);
  assert.deepEqual(lines.slice(1), [
    "ship · Claude Code",
    "general-review · waiting to start",
    "Replaced no-mistakes-review after round 15 · checks 1 passed, 1 failed",
  ]);
  assert.equal(card.attention, false);
  assert.equal(lines.filter((line) => /Replaced|Completed|Failed|Cancelled/.test(line)).length, 1);
});

test("Completed, failed, cancelled and replaced each read differently", () => {
  const words = (outcome: "completed" | "failed" | "cancelled" | "replaced") =>
    read(sessionCard(item({ taskId: "t", history: { slug: "review", version: 1, outcome, round: 4, checks: [] } }), 80)).pop();
  assert.deepEqual(
    [words("completed"), words("failed"), words("cancelled"), words("replaced")],
    ["Completed review after round 4", "Failed review in round 4", "Cancelled review in round 4", "Replaced review after round 4"],
  );
});

test("Without a bound workflow or history the card is unchanged", () => {
  const lines = read(sessionCard(item({ taskId: "t" }), 60));
  assert.deepEqual(lines, ["● Task t", "ship · Claude Code"]);
});

test("Without a stage list a card names its workflow and where it is, and a blocked run reads as blocked", () => {
  const card = sessionCard(item({ taskId: "t", run: run({ slug: "ship", status: "blocked", phase: null, blockedReason: "round_limit" }) }), 60);
  const workflow = card.lines[1]!;
  assert.equal(spansText(workflow), "ship · round_limit");
  assert.equal(workflow[0]?.role, "blocked");
});

test("A wait that clears by itself is not drawn as a blocker, and one only a person can clear still is", () => {
  const wait = sessionCard(item({ taskId: "t", run: run({ slug: "ship", status: "waiting_for_action", phase: "pull_request", blockedReason: null }) }), 60);
  assert.equal(spansText(wait.lines[1]!), "ship · pull_request");
  assert.equal(wait.lines[1]![0]?.role, "workflow", "not the blocked colour");
  const stuck = sessionCard(item({ taskId: "t", run: run({ slug: "ship", status: "waiting_for_action", phase: "pull_request", blockedReason: "pull_request_wrong_branch" }) }), 60);
  assert.equal(stuck.lines[1]![0]?.role, "blocked");
});

const reviewer = (name: string, state: "passed" | "failed" | "running") =>
  ({ name, runner: "claude", model: null, state, attempt: 1, startedAt: null, endedAt: null, failure: null }) as const;

test("A session card with no pull request and nothing failed keeps four lines", () => {
  const card = sessionCard(
    item({ taskId: "t", run: run({ step: 1, of: 3, stages: STAGES, stageIndex: 1, reviewers: [reviewer("security-review", "passed")], checks: [{ name: "ci / lint", state: "passed" }] }) }),
    60,
  );
  assert.equal(read(card).length, 4, "heading, facts, stages, rounds");
  assert.equal(prFailuresLine({}, 60), null);
});

test("A session card's fifth line names its pull request and colours it by its checks", () => {
  const cases = [
    ["passing", "#482 · checks passing", "ready"],
    ["failing", "#482 · checks failing", "blocked"],
    ["pending", "#482 · checks pending", "running"],
    [null, "#482", "meta"],
  ] as const;
  for (const [checks, text, role] of cases) {
    const card = sessionCard(item({ taskId: "t", pr: { number: 482, url: "https://example.test/pr/482", checks }, run: run({ step: 1, of: 3, stages: STAGES, stageIndex: 1 }) }), 60);
    const lines = read(card);
    assert.equal(lines.length, 5);
    assert.equal(lines.at(-1), text);
    assert.deepEqual(card.lines.at(-1)?.map((part) => part.role), [role]);
  }
});

test("A pull request with no run is said once, on its own line", () => {
  const card = sessionCard(item({ taskId: "t", pr: { number: 7, url: "u", checks: "passing" } }), 60);
  assert.deepEqual(read(card).slice(1), ["ship · Claude Code", "#7 · checks passing"]);
});

test("Failed reviewers and checks are named short after a blocked cross, and passing ones are not", () => {
  const failures = run({
    reviewers: [reviewer("security-review", "failed"), reviewer("general-review", "passed"), reviewer("docs reviewer", "running")],
    checks: [{ name: "ci / lint", state: "failed" }, { name: "ci / test", state: "passed" }],
  });
  const only = prFailuresLine({ run: failures }, 60)!;
  assert.equal(spansText(only), "╳ security, lint");
  assert.ok(only.every((part) => part.role === "blocked"));

  const both = prFailuresLine({ pr: { number: 482, url: "u", checks: "failing" }, run: failures }, 60)!;
  assert.equal(spansText(both), "#482 · checks failing · ╳ security, lint");
  assert.deepEqual(both.map((part) => part.role), ["blocked", "meta", "blocked"]);
  assert.equal(read(sessionCard(item({ taskId: "t", run: failures }), 60)).at(-1), "╳ security, lint");
});

test("A pull request and failures line too long for the card is cut at the end with …", () => {
  const many = run({ reviewers: ["security", "performance", "accessibility", "architecture"].map((name) => reviewer(`${name}-review`, "failed")) });
  const line = prFailuresLine({ pr: { number: 482, url: "u", checks: "failing" }, run: many }, 30)!;
  assert.equal(spansText(line), "#482 · checks failing · ╳ sec…");
  assert.equal(spansText(line).length, 30);
  assert.equal(line.at(-1)?.role, "blocked", "the cut part keeps its colour");
  const prCut = prFailuresLine({ pr: { number: 482, url: "u", checks: "pending" }, run: many }, 10)!;
  assert.equal(spansText(prCut), "#482 · ch…");
  for (const columns of [30, 40]) {
    for (const text of read(sessionCard(item({ taskId: "t", pr: { number: 482, url: "u", checks: "failing" }, run: many }), columns))) {
      assert.ok(text.length <= cardColumns(columns), `${columns}: "${text}" is ${text.length} wide`);
    }
  }
});

test("A failed reviewer's or check's name is shortened to the part a person recognises", () => {
  assert.equal(shortFailureName("security-review"), "security");
  assert.equal(shortFailureName("Docs Reviewer"), "Docs");
  assert.equal(shortFailureName("style_review"), "style");
  assert.equal(shortFailureName("ci / lint"), "lint");
  assert.equal(shortFailureName("CI/build-and-test"), "build-and-test");
  assert.equal(shortFailureName("review"), "review", "a name that is only the word stays");
  assert.equal(shortFailureName("preview"), "preview", "a word ending in review is not cut");
  assert.equal(shortFailureName("ci /"), "ci /", "a name with nothing after its slash stays whole");
});

test("A Needs you card says how long it has waited, on what, and quotes the question", () => {
  const card = needsYouCard(
    item({ taskId: "ask", title: "auth-docs", state: "waiting", changedAt: 1_000, pending: { reviewId: "r", kind: "question", question: "Delete the shim?", allowsText: true, dashboardOnly: false } }),
    60,
    1_000 + 7 * 60_000,
  );
  assert.deepEqual(read(card), ["▲ auth-docs", "waited 7m · question", "Delete the shim?"]);
  assert.equal(card.key, "needs:ask");
  assert.equal(card.attention, true, "drawn in the warning colour");
});

test("A stopped Needs you card renders stage progress, failure evidence, and carried pass provenance", () => {
  const stop = { need: "hard" as const, stopKey: "stop-2", since: 1_000, cause: "Review stopped" };
  const phase = "failed_outcome";
  const stoppedRun = run({ status: "failed", phase, step: 2, of: 3, attention: stop });
  const row = item({ taskId: "failed", title: "Review checkout", state: "failed", run: stoppedRun });
  const carried = {
    nodeId: "types", name: "Typecheck", slot: "typecheck", workingDirectory: null,
    status: "Carried pass", tone: "passed" as const, attempt: null, carriedFrom: "Round 1",
    sourceSubmissionId: "round-1", skipReason: null, failure: null,
  };
  const stageLedger: WorkflowStageLedger = {
    stopKey: stop.stopKey, revision: 3, phase, cause: "Checks need attention", repository: null,
    progress: { completed: 1, current: 1, total: 2 },
    stages: [
      { name: "Types", status: "Carried pass", members: [carried] },
      { name: "Tests", status: "Blocked", members: [{
        nodeId: "tests", name: "Unit tests", slot: "test", workingDirectory: null,
        status: "Failed", tone: "failed", attempt: { id: "attempt-2", number: 2 }, carriedFrom: null,
        sourceSubmissionId: "round-2", skipReason: null,
        failure: {
          reason: "command_failed", attribution: "current_attempt", description: "The command exited with status 1.",
          timeoutMs: null, nextStep: "Inspect the failed assertion.", exitCode: 1, verdict: null,
          evidence: { state: "available", excerpt: "Assertion failed at [path]", truncated: true },
          artifacts: [{ kind: "stdout", state: "stale", id: null }, { kind: "stderr", state: "empty", id: null }],
        },
      }] },
    ],
    unplaced: [], exclusions: [],
  };
  const withLedger = { ...row, run: { ...stoppedRun, stageLedger } };

  assert.deepEqual(read(needsYouCard(withLedger, 80, 10_000, true)), [
    "▲ Review checkout",
    "Checks need attention",
    "1 of 2 stages complete · Stage 2 of 2",
    "Typecheck · Carried pass · Round 1",
    "Unit tests · Failed · Attempt 2 · Exit status 1",
    "The command exited with status 1.",
    "Assertion failed at [path]",
    "Excerpt truncated.",
    "stdout · No longer current",
    "stderr · Empty",
    "Inspect the failed assertion.",
    "rounds ●●○ R2/3",
  ]);
  assert.deepEqual(read(needsYouCard(row, 80, 10_000, true)), [
    "▲ Review checkout", "Review stopped", "rounds ●●○ R2/3",
  ]);
  assert.deepEqual(read(needsYouCard({ ...row, run: { ...stoppedRun, stageLedgerState: "corrupt" } }, 80, 10_000, true)), [
    "▲ Review checkout", "Review stopped", "Stage evidence · Unreadable", "rounds ●●○ R2/3",
  ]);
});

test("A resident card reads loop state · model · context, then when it runs next", () => {
  const card = residentCard(resident({ runId: "r1", name: "Librarian", loopState: "waiting", model: "Haiku 4.5", contextPercent: 41.6, nextWakeAt: 10 * 60_000 }), 60, 0);
  assert.deepEqual(read(card), ["◌ Librarian", "waiting · Haiku 4.5 · ctx 42%", "next run in 10m"]);
  assert.equal(card.key, "resident:r1");
  assert.deepEqual(card.follow, { taskId: "task-r1", title: "Librarian" });
  assert.deepEqual(read(residentCard(resident({ runId: "r2", loopState: "paused", pauseReason: "budget" }), 60, 0)).at(-1), "paused · budget");
});

test("The next run reads due now, then seconds under a minute, then minutes and hours, and nothing when none is scheduled", () => {
  const at = 1_000_000;
  assert.equal(nextRunLabel(null, at), null);
  assert.equal(nextRunLabel(at, at), "next run due now");
  assert.equal(nextRunLabel(at - 5_000, at), "next run due now", "a wake already past is due, not negative");
  assert.equal(nextRunLabel(at + 1, at), "next run in 1s", "under a second rounds up, never 0s");
  assert.equal(nextRunLabel(at + 45_000, at), "next run in 45s");
  assert.equal(nextRunLabel(at + 59_999, at), "next run in 60s");
  assert.equal(nextRunLabel(at + 60_000, at), "next run in 1m");
  assert.equal(nextRunLabel(at + 5 * 60_000 + 30_000, at), "next run in 5m");
  assert.equal(nextRunLabel(at + 60 * 60_000, at), "next run in 1h");
  assert.equal(nextRunLabel(at + 125 * 60_000, at), "next run in 2h 5m");
});

test("A resident's status names its state in a word, then why it is paused or when it runs next", () => {
  const status = (overrides: Partial<Parameters<typeof resident>[0]>) => spansText(residentStatus(resident({ runId: "r", ...overrides }), 0));
  assert.equal(status({ loopState: "working" }), "Running");
  assert.equal(status({ loopState: "working", runRequestedAt: 1 }), "Running · run requested");
  assert.equal(status({ loopState: "waiting", nextWakeAt: 5 * 60_000 }), "Waiting · next run in 5m");
  assert.equal(status({ loopState: "waiting", nextWakeAt: null }), "Waiting");
  assert.equal(status({ loopState: "compacting" }), "Compacting");
  assert.equal(status({ loopState: "paused", pauseReason: "budget", nextWakeAt: 5 * 60_000 }), "Paused · budget", "a paused resident does not promise a run");
  assert.equal(status({ loopState: "paused" }), "Paused");
  assert.equal(status({ loopState: "ended" }), "Ended");
  const long = residentStatus(resident({ runId: "r", loopState: "paused", pauseReason: "x".repeat(200) }), 0, 30);
  assert.ok(spansText(long).length <= 30, "a long pause reason is cut to the line");
});

test("A resident at work is unmistakable: the working glyph, set to turn, and its state in the running colour", () => {
  const card = residentCard(resident({ runId: "r1", name: "Librarian", loopState: "working", model: "Haiku 4.5" }), 60, 0);
  assert.deepEqual(read(card), ["✻ Librarian", "running · Haiku 4.5"]);
  assert.equal(card.working, true);
  assert.deepEqual(card.heading[0], { text: "✻", role: "running" });
  assert.deepEqual(card.lines[0]?.[0], { text: "running", role: "running" });
  const detail = residentCard(resident({ runId: "r1", name: "Librarian", loopState: "working" }), 60, 0, "detail");
  assert.equal(detail.working, true, "its detail view's header turns too");
  assert.deepEqual(detail.lines[0]?.[0], { text: "Running", role: "running" });
  for (const loopState of ["waiting", "compacting", "paused", "ended"] as const) {
    assert.equal(residentCard(resident({ runId: "r1", loopState }), 60, 0).working, undefined, `${loopState} does not turn`);
  }
});

test("A resident's detail card leads with its status and says its state once", () => {
  const card = residentCard(resident({ runId: "r1", name: "Librarian", loopState: "waiting", model: "Haiku 4.5", contextPercent: 41.6, nextWakeAt: 90_000 }), 60, 0, "detail");
  assert.deepEqual(read(card), ["◌ Librarian", "Waiting · next run in 1m", "Haiku 4.5 · ctx 42%"]);
  assert.deepEqual(read(residentCard(resident({ runId: "r2", name: "Gardener", loopState: "paused" }), 60, 0, "detail")), ["‖ Gardener", "Paused"]);
});

test("A long history line keeps its check totals by shortening the workflow name", () => {
  const line = spansText(historyLine({ slug: "a-very-long-workflow-name-indeed", version: 1, outcome: "replaced", round: 15, checks: [{ name: "a", state: "passed" }, { name: "b", state: "failed" }] }, 62));
  assert.ok(line.length <= 62, line);
  assert.ok(line.endsWith("round 15 · checks 1 passed, 1 failed"), line);
  assert.ok(line.startsWith("Replaced a-"), line);
});

test("Before the first submission the whole repair allowance is left", async () => {
  const { workflowRoundFigures } = await import("../src/shared/workflow.ts");
  assert.deepEqual(workflowRoundFigures({ round: 0, maxRepairRounds: 15 }, false), { used: 0, allowed: 15, left: 15, spent: false, actionable: false });
  assert.equal(workflowRoundFigures({ round: 1, maxRepairRounds: 15 }, false).left, 15);
  assert.equal(workflowRoundFigures({ round: 15, maxRepairRounds: 15 }, false).left, 1);
});

test("In a narrow pane the history line says its check totals more briefly before it drops any", () => {
  const history = { slug: "no-mistakes-review", version: 1, outcome: "replaced" as const, round: 15, checks: [{ name: "a", state: "passed" as const }, { name: "b", state: "failed" as const }] };
  const narrow = spansText(historyLine(history, 44));
  assert.ok(narrow.length <= 44 && narrow.includes("✓1 ╳1") && narrow.includes("round 15"), narrow);
  // Wording that fits is kept.
  assert.ok(spansText(historyLine(history, 80)).endsWith("round 15 · checks 1 passed, 1 failed"));
});

test("a stall shows the daemon's cause and the time since its verdict clock, independent of task age", () => {
  const attention = { need: "stall" as const, cause: "waiting for a push", since: 60_000, stopKey: "stall-key" };
  const row = item({ taskId: "stall", state: "blocked", changedAt: 21 * 60_000, run: run({ attention }) });
  assert.ok(read(needsYouCard(row, 60, 23 * 60_000, true)).includes("waiting for a push for 22m"));
});

test("CodeRabbit change requests are named apart from command failures in compact Inbox cards", () => {
  const checks = [
    { name: "lint", state: "failed" },
    { name: "coderabbit", state: "failed", changesRequested: true },
  ] as const;
  const card = sessionCard(item({ taskId: "changes", run: run({ checks: [...checks] }) }), 80);
  assert.deepEqual(read(card).slice(-2), ["╳ lint", "CodeRabbit · Changes requested"]);
  assert.match(spansText(historyLine({ slug: "review", version: 1, outcome: "replaced", round: 1, checks: [...checks] }, 100)),
    /1 failed, changes requested \(1\)$/);
});

test("a 44-column Inbox card preserves CodeRabbit changes requested alongside a PR and failed lint", () => {
  const card = sessionCard(item({
    taskId: "narrow-review",
    pr: { number: 123, url: "https://example.invalid/123", checks: "failing" },
    run: run({ checks: [
      { name: "lint", state: "failed" },
      { name: "coderabbit", state: "failed", changesRequested: true },
    ] }),
  }), 44);
  assert.ok(read(card).includes("CodeRabbit · Changes requested"));
  assert.ok(read(card).includes("#123 · checks failing · ╳ lint"));
  for (const line of read(card)) assert.ok(line.length <= cardColumns(44));
});

test("compact Inbox cards name a CodeRabbit execution error and show its one-line cause", () => {
  const cause = "CodeRabbit reported a rate limit.";
  const row = item({
    taskId: "review-error",
    state: "blocked",
    pr: { number: 123, url: "https://example.invalid/123", checks: "failing" },
    run: run({
      checks: [
        { name: "lint", state: "failed" },
        { name: "arbitrary-check", state: "failed", codeRabbitError: { cause } },
      ],
      attention: { need: "hard", cause, since: 0, stopKey: "rate-limit" },
    }),
  });
  const card = read(sessionCard(row, 44));
  assert.ok(card.includes("#123 · checks failing · ╳ lint"));
  assert.deepEqual(card.slice(-2), ["Command failed to run · CodeRabbit", cause]);
  assert.ok(card.every((line) => line.length <= cardColumns(44)));
  assert.deepEqual(read(needsYouCard(row, 44, 0)).slice(1, 3), ["Command failed to run · CodeRabbit", cause]);
});

test("compact Inbox cards attribute each CodeRabbit outcome and cause to its own node", () => {
  const first = { name: "cr1", state: "failed" as const, codeRabbitError: { cause: "CodeRabbit reported a rate limit." } };
  const second = { name: "cr2", state: "failed" as const, codeRabbitError: { cause: "CodeRabbit could not start." } };
  const mixed = { name: "cr1", state: "failed" as const, changesRequested: true as const };
  const rows = [
    { checks: [first, second], expected: [
      "CodeRabbit (cr1) · Command failed to run", first.codeRabbitError.cause,
      "CodeRabbit (cr2) · Command failed to run", second.codeRabbitError.cause,
    ] },
    { checks: [mixed, second], expected: [
      "CodeRabbit (cr1) · Changes requested",
      "CodeRabbit (cr2) · Command failed to run", second.codeRabbitError.cause,
    ] },
  ];
  for (const { checks, expected } of rows) {
    const row = item({ taskId: "two-checks", state: "blocked", run: run({
      checks, attention: { need: "hard", cause: second.codeRabbitError.cause, since: 0, stopKey: "code-rabbit-stop" },
    }) });
    const session = read(sessionCard(row, 44));
    assert.deepEqual(session.slice(-expected.length), expected);
    assert.deepEqual(read(needsYouCard(row, 44, 0)).slice(1, 1 + expected.length), expected);
    assert.deepEqual(read(sessionCard(row, 40)).slice(-3), ["CodeRabbit (cr2)", "Command failed to run", second.codeRabbitError.cause]);
  }
});
