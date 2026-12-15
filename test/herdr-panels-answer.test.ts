import assert from "node:assert/strict";
import test from "node:test";

import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS } from "../src/server/herdr-panels/names.ts";
import { formatResponse } from "../src/shared/review-item.ts";
import type { PlanDecision, PlanDecisionAnswer } from "../src/shared/types.ts";
import { asKind, loadPanel, treeOf } from "./helpers/herdr-panels-harness.ts";

/** The Inbox carries the answer code; its helpers are the shipped JavaScript. */
const { helpers } = loadPanel(panelMods().find((m) => m.name === PANEL_MODS.inbox)!);

const STORE: PlanDecision = {
  id: "store", question: "Which store?", allowOther: true,
  options: [{ id: "redis", label: "Redis" }, { id: "pg", label: "Postgres" }],
} as PlanDecision;
const SHAPE: PlanDecision = { id: "shape", question: "Which shape?", allowOther: false, options: [{ id: "flat", label: "Flat" }, { id: "deep", label: "Deep" }] } as PlanDecision;

test("the panel words a response exactly as the dashboard does", () => {
  const cases: Array<{ decisions: PlanDecision[]; answers: PlanDecisionAnswer[]; lead: string }> = [
    { decisions: [STORE], answers: [{ decisionId: "store", selected: ["redis"], other: null }], lead: "Answered:" },
    { decisions: [STORE], answers: [{ decisionId: "store", selected: [], other: "  SQLite  " }], lead: "Answered:" },
    { decisions: [STORE], answers: [{ decisionId: "store", selected: ["pg"], other: "with replicas" }], lead: "Answered:" },
    { decisions: [STORE], answers: [], lead: "Answered:" },
    { decisions: [STORE, SHAPE], answers: [{ decisionId: "shape", selected: ["deep"], other: "ignored", note: " keep it small " }], lead: "Plan decisions submitted:" },
    { decisions: [SHAPE], answers: [{ decisionId: "shape", selected: ["flat", "deep"], other: null }], lead: "Plan decisions submitted:" },
  ];
  for (const { decisions, answers, lead } of cases) {
    assert.equal(helpers.formatResponse(decisions, answers, lead), formatResponse(decisions, answers, lead), JSON.stringify(answers));
  }
});

test("an answer names the option by its id and refuses what the question does not take", () => {
  const review = { kind: "input", decisions: [STORE] };
  assert.deepEqual(helpers.resolveBody(review, "answer", { option: "Redis" }).selections, [{ decisionId: "store", selected: ["redis"], other: null }]);
  assert.deepEqual(helpers.resolveBody(review, "answer", { option: "Mongo" }), { error: "Mongo is no longer one of the options." });
  assert.deepEqual(helpers.resolveBody(review, "answer", {}), { error: "Pick an option or type an answer." });
  assert.deepEqual(helpers.resolveBody({ kind: "input", decisions: [SHAPE] }, "answer", { text: "Round" }), { error: "This question takes one of its options." });
  assert.deepEqual(helpers.resolveBody({ kind: "input", decisions: [STORE, SHAPE] }, "answer", { option: "Redis" }), { error: "This question has several parts. Answer it in Mission Control." });
});

test("a request with no decisions takes the typed text as its whole response", () => {
  assert.deepEqual(helpers.resolveBody({ kind: "input", decisions: [] }, "answer", { text: "Yes" }), { action: "answer", response: "Yes", by: "human" });
  assert.deepEqual(helpers.resolveBody({ kind: "input" }, "answer", { text: "  " }), { error: "Type an answer first." });
  assert.deepEqual(helpers.resolveBody({ kind: "plan" }, "request_changes", {}), { error: "Say what should change first." });
  assert.deepEqual(helpers.resolveBody({}, "something", {}), { error: "The panel can't send that answer." });
});

test("an approval goes ahead only on the revision the inbox still names", () => {
  const tree = treeOf([asKind("plan", { reviewId: "rv-plan", revisionHash: "h1" })]);
  assert.equal(helpers.staleApproval("h1", tree, "rv-plan"), null);
  assert.equal(helpers.staleApproval("h0", tree, "rv-plan"), "This changed since you read it. Read the new revision before approving.");
  assert.equal(helpers.staleApproval("h1", treeOf([]), "rv-plan"), "This request was answered or replaced. Look again before approving.");
  assert.equal(helpers.staleApproval(null, treeOf([]), "rv-plan"), null, "nothing to compare, nothing to refuse");
});

test("a managed plan's link names its plan and revision", () => {
  assert.deepEqual(helpers.planOfLink("/?plan=p%201&revision=3"), { planId: "p 1", revision: 3 });
  assert.equal(helpers.planOfLink("/?plan=p1"), null);
  assert.equal(helpers.planOfLink(null), null);
  assert.deepEqual(helpers.planMarkdown({ files: [{ name: "b.md" }, { name: "plan.md" }, { name: "c.svg" }] }).map((f: { name: string }) => f.name), ["plan.md", "b.md"]);
});
