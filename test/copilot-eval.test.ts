import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { z } from "zod";
import { renderCopilotDocsIndex } from "../scripts/copilot-knowledge.ts";

// Copilot's eval set (Phase 5 of `docs/plans/copilot/`, `docs/copilot.md#answer-quality`): the 32
// "how do I" questions and four traps that guard answer quality. CI checks only the set's
// structure here, with no model call. `scripts/copilot-eval.ts` scores a real model by hand.

const EvalRowSchema = z.strictObject({
  id: z.string().regex(/^(Q\d+|T\d+)$/),
  kind: z.enum(["how-to", "trap"]),
  question: z.string().min(1),
  expected: z.string().min(1),
  citations: z.array(z.string().regex(/^docs\/[a-z0-9-]+\.md#[\p{L}\p{N}_-]+$/u)).min(1),
});
const EvalSetSchema = z.strictObject({
  version: z.literal(1),
  source: z.string(),
  passMark: z.number().min(0.9).max(1),
  rows: z.array(EvalRowSchema),
});

const set = EvalSetSchema.parse(JSON.parse(readFileSync(new URL("./fixtures/copilot-eval.json", import.meta.url), "utf8")));
const keys = new Set(renderCopilotDocsIndex().sections.map((section) => section.key));

/** The stated negatives a trap's expected answer opens with. */
const NEGATIVES = ["There is none", "Mission Control does not"];

test("the set holds the plan's 32 how-to questions and 4 traps, and nothing else", () => {
  const howTo = set.rows.filter((row) => row.kind === "how-to");
  const traps = set.rows.filter((row) => row.kind === "trap");
  assert.equal(howTo.length, 32);
  assert.equal(traps.length, 4);
  assert.deepEqual(howTo.map((row) => row.id), Array.from({ length: 32 }, (_, index) => `Q${index + 1}`));
  assert.deepEqual(traps.map((row) => row.id), ["T1", "T2", "T3", "T4"]);
  assert.equal(new Set(set.rows.map((row) => row.question)).size, set.rows.length, "no question is asked twice");
  // Acting and refusals are covered by the authorization tests and the copilot-acting spec.
  for (const row of set.rows) {
    assert.doesNotMatch(row.question, /^(Create|Delete|Dispatch|Cancel|Schedule a task|Change my)\b/, `${row.id} is a how-to question, not an act request`);
  }
});

test("every row has a non-empty expected answer and at least one citation", () => {
  for (const row of set.rows) {
    assert.ok(row.expected.trim().length > 10, `${row.id} has an expected answer`);
    assert.ok(row.citations.length >= 1, `${row.id} cites a doc`);
  }
});

test("every cited path#anchor resolves in the docs index", () => {
  const missing = set.rows.flatMap((row) => row.citations.filter((key) => !keys.has(key)).map((key) => `${row.id}: ${key}`));
  assert.deepEqual(missing, [], "every citation names a heading in docs/");
});

test("rows 2, 4, 5 and 6 cite the Task kinds heading Phase 1 added", () => {
  for (const id of ["Q2", "Q4", "Q5", "Q6"]) {
    assert.equal(set.rows.find((row) => row.id === id)?.citations[0], "docs/dispatch-and-backlog.md#task-kinds", id);
  }
});

test("every trap's expected answer is a stated negative", () => {
  for (const trap of set.rows.filter((row) => row.kind === "trap")) {
    assert.ok(NEGATIVES.some((negative) => trap.expected.startsWith(negative)), `${trap.id} opens with a stated negative: ${trap.expected}`);
  }
  for (const row of set.rows.filter((candidate) => candidate.kind === "how-to")) {
    assert.ok(!NEGATIVES.some((negative) => row.expected.startsWith(negative)), `${row.id} is answered, not refused`);
  }
});
