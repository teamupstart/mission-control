// Post-commit effects held for a library write (`src/server/workflows/post-commit.ts`).
import assert from "node:assert/strict";
import test from "node:test";
import { afterCommit, holdingEffects } from "../src/server/workflows/post-commit.ts";

test("outside a hold an effect runs at once", () => {
  const ran: string[] = [];
  afterCommit(() => ran.push("now"));
  assert.deepEqual(ran, ["now"]);
});

test("a held effect runs only on release, and a failing one does not drop the rest", () => {
  const ran: string[] = [];
  const { release } = holdingEffects(() => {
    afterCommit(() => ran.push("first"));
    afterCommit(() => { throw new Error("publish failed"); });
    afterCommit(() => ran.push("after the failure"));
  });
  assert.deepEqual(ran, [], "nothing runs before the commit");
  assert.throws(release, /publish failed/, "the first failure is reported once the queue is done");
  assert.deepEqual(ran, ["first", "after the failure"]);
});

test("a write that throws drops its effects, and a nested hold keeps its own queue", () => {
  const ran: string[] = [];
  assert.throws(() => holdingEffects(() => {
    afterCommit(() => ran.push("dropped"));
    throw new Error("rolled back");
  }));
  const outer = holdingEffects(() => {
    afterCommit(() => ran.push("outer"));
    holdingEffects(() => afterCommit(() => ran.push("trial")));
  });
  outer.release();
  assert.deepEqual(ran, ["outer"]);
});
