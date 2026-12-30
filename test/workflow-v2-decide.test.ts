import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACCEPTED_NOTE, MERGED_NOTE, OFF_NOTE, decide, type Action, type DecideFacts, type DecideMember, type DecideResult,
} from "../src/server/workflows-v2/decide.ts";
import type { V2ResultOutcome } from "../src/shared/workflow-v2/lists.ts";
import { stagedGraph, type GraphMember } from "./helpers/workflow-v2-graph.ts";

const judge = (over: Partial<DecideMember> = {}): DecideMember =>
  ({ kind: "judge", limit: 3, atLimit: "pause", mayAsk: true, recheck: false, off: false, ...over });

const done = (nodeId: string, round: number, outcome: V2ResultOutcome, finishedAt = 1): DecideResult =>
  ({ nodeId, round, state: "done", outcome, error: null, finishedAt });
const open = (nodeId: string, round: number, state: "running" | "retry" | "asking" = "running", error: string | null = null): DecideResult =>
  ({ nodeId, round, state, outcome: null, error, finishedAt: null });

const step = (id: string): GraphMember => ({ id, kind: "session_action" });
const command = (id: string): GraphMember => ({ id, kind: "check" });
const COMMAND = judge({ kind: "command", limit: null });
const STEP = judge({ kind: "step", limit: null });

function facts(stages: GraphMember[][], over: Partial<DecideFacts> = {}): DecideFacts {
  const members = Object.fromEntries(stages.flat().map((item) => {
    const { id, kind } = typeof item === "string" ? { id: item, kind: "persona" } : item;
    return [id, kind === "check" ? COMMAND : kind === "session_action" ? STEP : judge()];
  }));
  return {
    graph: stagedGraph(stages), state: "judging", round: 1, maxRepairRounds: 20, extraRounds: 0, accepted: false,
    members, results: [], copiesAfter: [null], skipPassedJudges: true, merged: false, ...over,
  };
}

const COPY: Action[] = [{ do: "take_copy", after: null }, { do: "wait", state: "judging", for: "copy" }];

test("a round copies the work once, then starts its whole first stage", () => {
  assert.deepEqual(decide(facts([["a", "b"], ["c"]], { copiesAfter: [] })), COPY);
  assert.deepEqual(decide(facts([["a", "b"], ["c"]])), [{ do: "start", nodeId: "a" }, { do: "start", nodeId: "b" }]);
});

test("a stage waits for all its members, and the next one starts only after everything passed", () => {
  const stages = [["a", "b"], ["c"]];
  assert.deepEqual(decide(facts(stages, { results: [done("a", 1, "failed"), open("b", 1)] })), [{ do: "wait", state: "judging", for: "judge" }]);
  assert.deepEqual(decide(facts(stages, { results: [done("a", 1, "passed"), open("b", 1, "retry")] })), [{ do: "wait", state: "judging", for: "judge" }]);
  assert.deepEqual(decide(facts(stages, { results: [done("a", 1, "passed"), done("b", 1, "skipped")] })), [{ do: "start", nodeId: "c" }]);
});

test("a failure goes back to the session with every finding of its stage", () => {
  const results = [done("a", 1, "failed"), done("b", 1, "failed")];
  assert.deepEqual(decide(facts([["a", "b"], ["c"]], { results })), [{ do: "send_findings", nodeIds: ["a", "b"] }]);
});

test("nothing happens while the session works, you are asked, or the run is over", () => {
  for (const state of ["working", "asking", "finished", "stopped"] as const) assert.deepEqual(decide(facts([["a"]], { state })), []);
});

test("a run passes when everything passed, and passes with notes when something didn't run", () => {
  assert.deepEqual(decide(facts([["a"]], { results: [done("a", 1, "passed")] })), [{ do: "finish", result: "passed", note: null }]);
  assert.deepEqual(decide(facts([["a"]], { results: [done("a", 1, "skipped")] })), [{ do: "finish", result: "passed_with_notes", note: null }]);
  assert.deepEqual(decide(facts([["a"]], { members: { a: judge({ off: true }) }, results: [done("a", 1, "failed")] })),
    [{ do: "finish", result: "passed_with_notes", note: null }]);
});

test("a judge that passed isn't asked again, unless the setting, Recheck or a skip says so", () => {
  const round2 = { round: 2, results: [done("a", 1, "passed"), done("b", 1, "failed")] };
  assert.deepEqual(decide(facts([["a", "b"]], round2)), [{ do: "reuse", nodeId: "a", fromRound: 1 }, { do: "start", nodeId: "b" }]);
  const both = [{ do: "start", nodeId: "a" }, { do: "start", nodeId: "b" }];
  assert.deepEqual(decide(facts([["a", "b"]], { ...round2, skipPassedJudges: false })), both);
  assert.deepEqual(decide(facts([["a", "b"]], { ...round2, members: { a: judge({ recheck: true }), b: judge() } })), both);
  assert.deepEqual(decide(facts([["a", "b"]], { ...round2, results: [done("a", 1, "skipped"), done("b", 1, "failed")] })), both);
});

test("a judge past its limit switches itself off or asks you, as its workflow says", () => {
  const failures = (count: number): DecideResult[] => Array.from({ length: count }, (_, index) => done("a", index + 1, "failed"));
  const at = (count: number, member: Partial<DecideMember>): Action[] =>
    decide(facts([["a"]], { round: count, results: failures(count), members: { a: judge(member) } }));
  assert.deepEqual(at(3, {}), [{ do: "send_findings", nodeIds: ["a"] }]);
  assert.deepEqual(at(4, {}), [{ do: "open_card", card: "judge_limit", nodeId: "a", reason: null }]);
  assert.deepEqual(at(4, { atLimit: "skip" }), [{ do: "switch_off", nodeId: "a", note: "Switched itself off after sending the work back 4 times." }]);
  assert.deepEqual(at(4, { mayAsk: false }), [{ do: "switch_off", nodeId: "a", note: "Switched itself off after sending the work back 4 times." }]);
  assert.deepEqual(at(4, { limit: null }), [{ do: "send_findings", nodeIds: ["a"] }]);
  assert.deepEqual(at(4, { limit: 8 }), [{ do: "send_findings", nodeIds: ["a"] }]);
});

test("the last repair round opens a card, and a judge that may not ask is switched off instead", () => {
  const last = { maxRepairRounds: 1, round: 2, results: [done("a", 1, "failed"), done("a", 2, "failed"), done("b", 2, "failed")] };
  const card = [{ do: "open_card", card: "rounds_used_up", nodeId: null, reason: null }];
  assert.deepEqual(decide(facts([["a", "b"]], last)), card);
  assert.deepEqual(decide(facts([["a", "b"]], { ...last, extraRounds: 1 })), [{ do: "send_findings", nodeIds: ["a", "b"] }]);
  const members = { a: judge(), b: judge({ mayAsk: false }) };
  assert.deepEqual(decide(facts([["a", "b"]], { ...last, members })),
    [{ do: "switch_off", nodeId: "b", note: "Switched itself off, because no repair round was left for its findings." }]);
  members.b.off = true;
  assert.deepEqual(decide(facts([["a", "b"]], { ...last, members })), card);
});

test("no repair rounds at all still gives the work its first review", () => {
  assert.deepEqual(decide(facts([["a"]], { maxRepairRounds: 0, copiesAfter: [] })), COPY);
  assert.deepEqual(decide(facts([["a"]], { maxRepairRounds: 0, results: [done("a", 1, "failed")] })),
    [{ do: "open_card", card: "rounds_used_up", nodeId: null, reason: null }]);
});

test("a switched-off judge is skipped, and its earlier failure lets the round go on", () => {
  const members = { a: judge({ off: true }), b: judge() };
  assert.deepEqual(decide(facts([["a", "b"]], { members })), [{ do: "skip", nodeId: "a", note: OFF_NOTE }, { do: "start", nodeId: "b" }]);
  assert.deepEqual(decide(facts([["a", "b"], ["c"]], { members: { ...members, c: judge() }, results: [done("a", 1, "failed"), done("b", 1, "passed")] })),
    [{ do: "start", nodeId: "c" }]);
});

test("accepted work runs no more judges or Commands, but still does its steps", () => {
  const stages = [["a"], [command("tests")], [step("pr")]];
  const accepted = { accepted: true, results: [done("a", 1, "failed")] };
  assert.deepEqual(decide(facts(stages, accepted)), [{ do: "skip", nodeId: "tests", note: ACCEPTED_NOTE }]);
  const skipped = [...accepted.results, done("tests", 1, "skipped")];
  assert.deepEqual(decide(facts(stages, { ...accepted, results: skipped })), [{ do: "start", nodeId: "pr" }]);
  assert.deepEqual(decide(facts(stages, { ...accepted, results: [...skipped, done("pr", 1, "passed")] })), [{ do: "finish", result: "accepted", note: null }]);
});

test("a Command that can't run asks you at once, whatever runs beside it", () => {
  const results = [open("a", 1), open("tests", 1, "asking", "npm isn't installed")];
  assert.deepEqual(decide(facts([["a", command("tests")]], { results })),
    [{ do: "open_card", card: "command_cant_run", nodeId: "tests", reason: "npm isn't installed" }]);
});

test("what comes after a step reads a new copy", () => {
  const stages = [["a"], [step("fix")], ["b"]];
  const before = [done("a", 1, "passed")];
  assert.deepEqual(decide(facts(stages, { results: before })), [{ do: "start", nodeId: "fix" }]);
  assert.deepEqual(decide(facts(stages, { results: [...before, open("fix", 1)] })), [{ do: "wait", state: "step", for: "step" }]);
  const after = [...before, done("fix", 1, "passed", 2)];
  assert.deepEqual(decide(facts(stages, { state: "step", results: after })),
    [{ do: "take_copy", after: "fix" }, { do: "wait", state: "judging", for: "copy" }]);
  assert.deepEqual(decide(facts(stages, { results: after, copiesAfter: [null, "fix"] })), [{ do: "start", nodeId: "b" }]);
});

test("a pull request merged early ends the run, unless the judges were already done", () => {
  const early = [{ do: "finish", result: "not_reviewed", note: MERGED_NOTE }];
  for (const state of ["working", "judging", "asking"] as const) {
    assert.deepEqual(decide(facts([["a"]], { merged: true, state, results: [done("a", 1, "failed")] })), early);
  }
  const stages = [["a"], [step("pr")]];
  assert.deepEqual(decide(facts(stages, { merged: true, state: "step", results: [done("a", 1, "passed"), done("pr", 1, "passed")] })),
    [{ do: "finish", result: "passed", note: null }]);
  assert.deepEqual(decide(facts([["a"]], { merged: true, state: "stopped" })), []);
});

test("when no judge that was due could run, you are asked before the run goes on", () => {
  const down = (nodeId: string, round = 1): DecideResult => ({ ...done(nodeId, round, "skipped"), unavailable: true });
  const asks = [{ do: "open_card", card: "no_judge", nodeId: null, reason: null }];
  assert.deepEqual(decide(facts([["a", "b"]], { results: [down("a"), down("b")] })), asks);
  assert.deepEqual(decide(facts([["a"], [step("pr")]], { results: [down("a")] })), asks, "before a pull request as well");
  assert.deepEqual(decide(facts([["a", "b"]], { results: [down("a"), done("b", 1, "passed")] })),
    [{ do: "finish", result: "passed_with_notes", note: null }], "one judge is enough");
  assert.deepEqual(decide(facts([["a"], ["b"]], { results: [down("a")] })), [{ do: "start", nodeId: "b" }], "a later stage may still have one");

  // A pass that still stands isn't a review of this round, and a judge you switched off isn't due.
  const second = { round: 2, copiesAfter: [null] };
  assert.deepEqual(decide(facts([["a", "b"]], { ...second, results: [done("a", 1, "passed"), done("b", 1, "failed"), { ...done("a", 2, "passed"), reused: true }, down("b", 2)] })), asks);
  assert.deepEqual(decide(facts([["a", "b"]], { members: { a: judge(), b: judge({ off: true }) }, results: [done("a", 1, "passed"), down("b")] })),
    [{ do: "finish", result: "passed_with_notes", note: null }]);

  assert.deepEqual(decide(facts([["a"], [step("pr")]], { unreviewed: true, results: [down("a")] })), [{ do: "start", nodeId: "pr" }]);
  assert.deepEqual(decide(facts([["a"]], { unreviewed: true, results: [down("a")] })), [{ do: "finish", result: "not_reviewed", note: null }]);
});
