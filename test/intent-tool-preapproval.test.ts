import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Which launches pre-approve the intent tools (docs/plans/editable-intent, phase 2): only while the
// flag is on, on a resume as on the first launch, and on the Agent SDK runtime as in a terminal
// argv. And the card's decision id is Mission Control's alone.

const home = tempDir("mission-intent-tool-preapproval-");
process.env.MISSION_HOME = home;

const flags = await import("../src/server/feature-flags/index.ts");
const { MISSION_MCP_TOOLS, missionMcpVocabulary } = await import("../src/server/mission-mcp.ts");
const { resumeContext } = await import("../src/server/resume-context.ts");
const { sdkAskChannel } = await import("../src/server/ask-channel-prompt.ts");
const { CreateReviewSchema } = await import("../src/shared/protocol.ts");
const { INTENT_PROPOSAL_DECISION } = await import("../src/shared/intent.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");

const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const INTENT_TOOLS = ["get_intent", "propose_intent_change"];
const setFlag = (enabled: boolean) =>
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "editable-intent", enabled }).ok, true);

test("the full Mission tools vocabulary carries the intent tools only while the flag is on", () => {
  assert.deepEqual([...missionMcpVocabulary(true)], [...MISSION_MCP_TOOLS]);
  const off = missionMcpVocabulary(false);
  assert.equal(off.some((tool) => INTENT_TOOLS.includes(tool)), false);
  assert.equal(off.length, MISSION_MCP_TOOLS.length - INTENT_TOOLS.length);
});

test("a judged task's resume keeps the intent tools its launch pre-approved, and only with the flag on", () => {
  const task = mkTask({ id: "task-resume", kind: "ship", status: "running" });
  const source = { id: "s1", cwd: "/wt/resume", runtime: "terminal", agent: "claude", agentSessionId: "a1", meta: null } as never;
  assert.equal(flags.getFeatureFlagsConfig().overrides["editable-intent"], undefined);
  const on = resumeContext(source, task, false, false);
  for (const tool of INTENT_TOOLS) assert.ok(on.requiredTools.includes(tool as never), `${tool} was dropped on resume`);
  setFlag(false);
  const off = resumeContext(source, task, false, false);
  assert.equal(off.requiredTools.some((tool) => INTENT_TOOLS.includes(tool)), false);
});

test("an Agent SDK launch allows the pre-approved Mission tools beside the operator input tools", () => {
  const plain = sdkAskChannel("mission")!;
  const withIntent = sdkAskChannel("mission", INTENT_TOOLS)!;
  for (const tool of INTENT_TOOLS) {
    assert.equal(plain.allowedTools.some((name) => name.endsWith(tool)), false);
    assert.equal(withIntent.allowedTools.some((name) => name.endsWith(tool)), true, `${tool} is not allowed`);
  }
  assert.ok(plain.allowedTools.every((name) => withIntent.allowedTools.includes(name)));
});

test("no caller may file a review carrying the intent card's decision id", () => {
  const review = (id: string) => CreateReviewSchema.safeParse({
    env: {}, kind: "input", title: "A question", body: "",
    decisions: [{ id, question: "Which?", options: [{ id: "a", label: "A" }] }],
  });
  assert.equal(review("choice").success, true);
  const reserved = review(INTENT_PROPOSAL_DECISION);
  assert.equal(reserved.success, false);
  assert.match(JSON.stringify(reserved.error?.issues), /reserved/);
});

test("a launch's prompt guidance follows the flag state the launch read, not a later toggle", async () => {
  const { withTaskKindContract } = await import("../src/server/task-contract.ts");
  const { INTENT_PROPOSAL_GUIDANCE } = await import("../src/shared/intent.ts");
  const task = mkTask({ id: "task-contract", kind: "ship", status: "running" });
  setFlag(true);
  assert.equal(withTaskKindContract(task, "Ship it", { editableIntent: false }).includes(INTENT_PROPOSAL_GUIDANCE), false);
  setFlag(false);
  assert.equal(withTaskKindContract(task, "Ship it", { editableIntent: true }).includes(INTENT_PROPOSAL_GUIDANCE), true);
  assert.equal(withTaskKindContract(task, "Ship it").includes(INTENT_PROPOSAL_GUIDANCE), false, "absent: read now");
});
