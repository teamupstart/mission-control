import assert from "node:assert/strict";
import test from "node:test";
import { TASK_KINDS } from "../src/shared/types.ts";
import { classifyCompletion, REPORT_SETTLEMENT, type ClassifyInput } from "../src/server/outcome-ledger/classify.ts";
import { RETRO_REPORT_RESULTS } from "../src/shared/outcome-ledger.ts";
import { retroSummary } from "../src/server/retro-worthiness.ts";

// The ledger's classification (plan 4.2): its exclusions, then the same worthiness rule the
// dashboard's Run retro offer reads, combined by `retroSummary()` and never re-implemented.

const base: ClassifyInput = { kind: "ship", tourDemo: false, retroFollowup: false, corrections: false, resolvedFindings: 0 };

test("a run with no evidence is recorded as no-lesson / clean, with no reasons", () => {
  assert.deepEqual(classifyCompletion(base), { record: true, outcome: "no-lesson", reason: "clean", retroReasons: [] });
});

test("evidence leaves the row retro-pending with a null outcome and its reasons", () => {
  assert.deepEqual(classifyCompletion({ ...base, corrections: true }), {
    record: true, outcome: null, reason: "retro-pending", retroReasons: ["corrections"],
  });
  assert.deepEqual(classifyCompletion({ ...base, resolvedFindings: 2 }), {
    record: true, outcome: null, reason: "retro-pending", retroReasons: ["findings"],
  });
});

test("every combination of corrections and findings yields retroSummary()'s reasons, in its order", () => {
  for (const corrections of [false, true]) {
    for (const resolvedFindings of [0, 1, 7]) {
      const verdict = classifyCompletion({ ...base, corrections, resolvedFindings });
      assert.equal(verdict.record, true);
      if (!verdict.record) continue;
      const summary = retroSummary({ corrections, resolvedFindings });
      assert.deepEqual(verdict.retroReasons, summary?.reasons ?? [], `${corrections}/${resolvedFindings}`);
      assert.equal(verdict.outcome === null, summary !== null);
      assert.equal(verdict.reason, summary ? "retro-pending" : "clean");
    }
  }
});

test("residents, tour demo tasks and post-merge retro follow-ups get no row, whatever the evidence", () => {
  const steered = { ...base, corrections: true, resolvedFindings: 3 };
  assert.deepEqual(classifyCompletion({ ...steered, kind: "resident" }), { record: false, skip: "resident" });
  assert.deepEqual(classifyCompletion({ ...steered, tourDemo: true }), { record: false, skip: "tour-demo" });
  assert.deepEqual(classifyCompletion({ ...steered, retroFollowup: true }), { record: false, skip: "retro-followup" });
});

test("every other task kind gets a row", () => {
  for (const kind of TASK_KINDS.filter((k) => k !== "resident")) {
    assert.equal(classifyCompletion({ ...base, kind }).record, true, kind);
  }
});

test("a waiting retro report settles the row from its result, ahead of the evidence, keeping the evidence's reasons", () => {
  const expected = {
    committed: ["lesson", "committed"],
    "none-approved": ["no-lesson", "none-approved"],
    dismissed: ["dismissed", "dismissed"],
    "nothing-to-propose": ["no-lesson", "nothing-to-propose"],
  } as const;
  for (const result of RETRO_REPORT_RESULTS) {
    assert.deepEqual(REPORT_SETTLEMENT[result], { outcome: expected[result][0], reason: expected[result][1] }, result);
    assert.deepEqual(classifyCompletion({ ...base, corrections: true, report: result }), {
      record: true, outcome: expected[result][0], reason: expected[result][1], retroReasons: ["corrections"],
    }, result);
    assert.deepEqual(classifyCompletion({ ...base, report: result }), {
      record: true, outcome: expected[result][0], reason: expected[result][1], retroReasons: [],
    }, `${result} on a clean run`);
  }
  // The exclusions still come first.
  assert.deepEqual(classifyCompletion({ ...base, kind: "resident", report: "committed" }), { record: false, skip: "resident" });
});
