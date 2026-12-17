// The sentence under a check outcome must agree with the exit code the card shows beside it.
import assert from "node:assert/strict";
import test from "node:test";
import { checkOutcomeSentence } from "../src/web/workflows/run-model.ts";

test("a pass whose command exited non-zero says so instead of claiming it exited zero", () => {
  const review = checkOutcomeSentence({ status: "passed", exitCode: 1, slot: "coderabbit" });
  assert.match(review, /exited with code 1/);
  assert.match(review, /verified findings, not the exit code, decided this result/);
  assert.doesNotMatch(review, /exited zero/);
  assert.match(checkOutcomeSentence({ status: "passed", exitCode: 2, slot: "coderabbit" }), /exited with code 2/);
  assert.match(checkOutcomeSentence({ status: "passed", exitCode: 3, slot: "test" }), /exited with code 3/);
});

test("every other outcome keeps the sentence it always had", () => {
  assert.match(checkOutcomeSentence({ status: "passed", exitCode: 0, slot: "test" }), /exited zero/);
  assert.match(checkOutcomeSentence({ status: "passed", exitCode: 0, slot: "coderabbit" }), /exited zero/);
  assert.match(checkOutcomeSentence({ status: "passed", exitCode: null, slot: "coderabbit" }), /exited zero/, "a reused or unrun pass has no code to contradict");
  assert.match(checkOutcomeSentence({ status: "failed", exitCode: 2, slot: "coderabbit" }), /exited non-zero/);
  assert.match(checkOutcomeSentence({ status: "skipped", exitCode: null, slot: "coderabbit" }), /No Command is configured/);
});
