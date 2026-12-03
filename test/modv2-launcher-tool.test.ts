import assert from "node:assert/strict";
import test from "node:test";
import { HOME_DISPATCH_OFFERED_KINDS } from "../src/shared/dispatch-options.ts";
import { LAUNCHER_TOOL_DESCRIPTION, LAUNCHER_TOOL_SCHEMA, proposalFrom } from "../src/modv2/hooks/launcher-tool.ts";

test("the tool promises the person confirms first, and is called only when asked", () => {
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /confirms or changes it on a card above the prompt before anything is created/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /only when the person asks/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /Never offer it unprompted/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /words about the task unchanged as `brief`/);
  assert.match(LAUNCHER_TOOL_DESCRIPTION, /Never put secrets in `context`/);
  assert.doesNotMatch(LAUNCHER_TOOL_DESCRIPTION, /\/mission-dispatch/, "Claude never sends the person to a command; the tool is its own way in");
});

test("the schema offers exactly the kinds the launcher can file", () => {
  assert.deepEqual(LAUNCHER_TOOL_SCHEMA.properties.kind.enum, [...HOME_DISPATCH_OFFERED_KINDS]);
  assert.deepEqual(LAUNCHER_TOOL_SCHEMA.required, ["brief"]);
});

test("a proposal keeps the person's words as typed and the context apart", () => {
  assert.deepEqual(proposalFrom({ brief: "  fix the flaky test ", context: " poller.ts ", title: " Fix flaky test ", kind: "bugfix", intent: "backlog", repo: "web" }), {
    kind: "bugfix", repo: "web", afterWork: null, when: "backlog", words: "  fix the flaky test ", title: "Fix flaky test", context: "poller.ts",
  });
});

test("an unknown or missing kind falls back to the recommendation, and no brief is no proposal", () => {
  assert.equal(proposalFrom({ brief: "investigate why the poller stalls", kind: "chat" })?.kind, "scout");
  assert.equal(proposalFrom({ brief: "fix the broken login" })?.kind, "bugfix");
  assert.equal(proposalFrom({ brief: "do it", intent: "later" })?.when, "now");
  assert.equal(proposalFrom({ brief: "   " }), null);
  assert.equal(proposalFrom({}), null);
});
