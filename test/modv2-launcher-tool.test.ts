import assert from "node:assert/strict";
import test from "node:test";
import { CONFIRM_TOO_SOON, CONFIRM_UNKNOWN, confirmRefusal, isPersonReply, kindFor } from "../src/modv2/hooks/launcher-tool.ts";

// `start_dispatch` is retired; what remains of its module is the kind a description suggests, who counts
// as the person replying, and the confirm rule `workflow_fix` shares.

test("an unknown or missing kind falls back to the recommendation, then the default", () => {
  assert.equal(kindFor("chat", "investigate why the poller stalls"), "scout");
  assert.equal(kindFor(undefined, "fix the broken login"), "bugfix");
  assert.equal(kindFor("plan", "fix the broken login"), "plan", "a kind that is offered is kept");
});

test("a confirm acts only on the latest proposal, and only after the person replied to it", () => {
  const pending = { code: "mc-3", replied: false };
  assert.equal(confirmRefusal(null, "mc-3"), CONFIRM_UNKNOWN, "nothing proposed");
  assert.equal(confirmRefusal({ ...pending, replied: true }, "mc-2"), CONFIRM_UNKNOWN, "a replaced proposal");
  assert.equal(confirmRefusal(pending, "mc-3"), CONFIRM_TOO_SOON, "Claude cannot approve its own proposal in the same turn");
  assert.equal(confirmRefusal({ ...pending, replied: true }, "mc-3"), null);
});

test("only the person's own message counts as a reply", () => {
  assert.equal(isPersonReply({ origin: { kind: "composer" } }), true);
  assert.equal(isPersonReply({ origin: { kind: "bridge" } }), true, "Remote Control is the person too");
  assert.equal(isPersonReply({ origin: { kind: "composer" }, command: { name: "clear" } }), false, "a slash command is not a reply");
  assert.equal(isPersonReply({ origin: { kind: "composer" }, isMeta: true }), false);
  for (const kind of ["sdk", "notification", "peer", "plugin", "unclassified"]) assert.equal(isPersonReply({ origin: { kind } }), false, kind);
  assert.equal(isPersonReply({}), false);
});
