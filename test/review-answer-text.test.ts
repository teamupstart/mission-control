// `withAnswerText`: the response an agent answer delivers when it carries selections and no text.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { after, test } from "node:test";
import type { PlanDecision, PlanDecisionAnswer, ReviewItem } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: the feature-flag store opens the state home this file names.
process.env.MISSION_HOME = realpathSync(tempDir("mission-review-answer-text-"));

const { withAnswerText } = await import("../src/server/review-answer-text.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { INBOX_DIRECT_ANSWERS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");

const setDirectAnswers = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: INBOX_DIRECT_ANSWERS_FLAG_ID, enabled });
after(() => setDirectAnswers(true));

// A `request_input` question as the MCP tool files it: decision `q`, positional option ids, no Other box.
const positional: PlanDecision[] = [{ id: "q", question: "Which path?", options: [{ id: "o0", label: "Safe" }, { id: "o1", label: "Fast" }] }];
// The same decision id with named option ids: only the inbox-direct-answers flag restores its Other box.
const named: PlanDecision[] = [{ id: "q", question: "Which path?", options: [{ id: "safe", label: "Safe" }, { id: "fast", label: "Fast" }] }];

const answer = (selections: PlanDecisionAnswer[] | null, response: string | null = null, action: "answer" | "approve" | "reject" | "dismiss" = "answer") =>
  ({ action, response, selections });

test("a selections-only answer to a request_input card delivers the choice, its typed text and its note", () => {
  for (const enabled of [true, false]) {
    setDirectAnswers(enabled);
    const result = withAnswerText({ kind: "input", decisions: positional }, answer([
      { decisionId: "q", selected: ["o1"], other: "after the release", note: "low risk" },
    ]));
    // Positional request_input cards always keep their Other box, so the typed text is delivered either way.
    assert.equal(result.response, "Answered:\n\n• Which path?\n  → Fast\n  Context: after the release\n  Note: low risk", `flag ${enabled}`);
  }
});

test("the inbox-direct-answers flag decides whether typed text on a named-option input card is delivered", () => {
  const selections: PlanDecisionAnswer[] = [{ decisionId: "q", selected: [], other: "neither, pause it" }];
  setDirectAnswers(true);
  assert.equal(withAnswerText({ kind: "input", decisions: named }, answer(selections)).response,
    "Answered:\n\n• Which path?\n  Other: neither, pause it");
  setDirectAnswers(false);
  // The dashboard offers no text box here with the flag off, so it is not read as an answer.
  assert.equal(withAnswerText({ kind: "input", decisions: named }, answer(selections)).response,
    "Answered:\n\n• Which path?\n  → (no selection)");
});

test("anything that is not a selections-only answer passes through unchanged", () => {
  setDirectAnswers(true);
  const selections: PlanDecisionAnswer[] = [{ decisionId: "q", selected: ["o0"], other: null }];
  const cases: Array<[string, Pick<ReviewItem, "kind" | "decisions">, ReturnType<typeof answer>]> = [
    ["approve", { kind: "plan", decisions: null }, answer(selections, null, "approve")],
    ["reject", { kind: "plan", decisions: null }, answer(selections, null, "reject")],
    ["dismiss", { kind: "input", decisions: positional }, answer(selections, null, "dismiss")],
    ["written response", { kind: "input", decisions: positional }, answer(selections, "Safe, because it is reversible")],
    ["no selections", { kind: "input", decisions: positional }, answer(null)],
    ["empty selections", { kind: "input", decisions: positional }, answer([])],
    ["no decisions", { kind: "input", decisions: null }, answer(selections)],
    ["empty decisions", { kind: "input", decisions: [] }, answer(selections)],
  ];
  for (const [label, review, resolution] of cases) {
    assert.equal(withAnswerText(review, resolution), resolution, label);
  }
});

test("a blank written response is replaced by the formatted selections", () => {
  setDirectAnswers(true);
  const result = withAnswerText({ kind: "input", decisions: positional }, answer([{ decisionId: "q", selected: ["o0"], other: null }], "   "));
  assert.equal(result.response, "Answered:\n\n• Which path?\n  → Safe");
});
