import assert from "node:assert/strict";
import test from "node:test";
import { GOAL_OPERATOR_HANDOFF_ONLY } from "../src/shared/goal.ts";
import { INTENT_MAX } from "../src/shared/protocol.ts";
import { intentDraftFallback } from "../src/server/foreman/intent-draft.ts";

test("the fallback for a failed draft is the current intent, cut to what the card's box holds", () => {
  assert.equal(intentDraftFallback("  Ship the parser \n"), "Ship the parser");
  const long = `${"x".repeat(INTENT_MAX)}\n\nrestriction`;
  assert.equal(intentDraftFallback(long), long.slice(0, INTENT_MAX));
});

test("a fallback that keeps the handoff hold is sent, and one whose cut lost it is not", () => {
  const held = `Ship the parser\n${GOAL_OPERATOR_HANDOFF_ONLY}`;
  assert.equal(intentDraftFallback(held), held);
  // The hold line is past the first INTENT_MAX characters, so the cut would lift it.
  assert.equal(intentDraftFallback(`${"x".repeat(INTENT_MAX)}\n${GOAL_OPERATOR_HANDOFF_ONLY}`), null);
  // Cut inside the limit, the hold survives.
  const inside = `${"x".repeat(INTENT_MAX - 100)}\n${GOAL_OPERATOR_HANDOFF_ONLY}\n${"y".repeat(500)}`;
  assert.equal(intentDraftFallback(inside), inside.slice(0, INTENT_MAX));
});
