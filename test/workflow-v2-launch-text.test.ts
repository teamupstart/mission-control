import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { WORKFLOWS_V2_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import type { TaskKind } from "../src/shared/types.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { createV2Fixture } from "./helpers/workflow-v2.ts";
import { OPEN_PR } from "./helpers/workflow-v2-steps.ts";
import { tempDir } from "./temp-root.mjs";

// What a task's first prompt says about its review. A V2 task hands its work in with submit_work,
// and is never sent to the tool its workflow refuses. Every other task reads what it always read.

const home = tempDir("mission-workflow-v2-launch-text-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { withOperatorInputTools } = await import("../src/server/mission-mcp.ts");
const { withTaskKindContract } = await import("../src/server/task-contract.ts");
const { intentWithRepoManifest } = await import("../src/server/dispatcher.ts");
const { sessionSubmitsWork } = await import("../src/server/workflow-engines/submits-work.ts");
const { workflowEvidenceContractAppendix } = await import("../src/server/workflows/agent-contract.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const REPO = "/repos/app";
const KINDS: TaskKind[] = ["ship", "bugfix", "document", "plan", "scout"];
const planSkills = { htmlPlans: "/html-plans", phasedPlan: "/phased-plan" } as never;
const prompt = (kind: TaskKind, inputs: Parameters<typeof withTaskKindContract>[2]): string => {
  const task = mkTask({ id: `text-${kind}`, kind, agent: "claude", repoRoot: REPO, worktreePath: REPO, workflowId: "a-workflow" });
  return withTaskKindContract(task, "Do the work.", { planSkills, ...inputs });
};

test("a V2 task is told about submit_work, once, and never about the tool its workflow refuses", async () => {
  const f = await createV2Fixture({ stages: [["Ann", "Bob"], [OPEN_PR]] });
  const text = f.v2.launchInstructions(f.workflow.workflowId)!;
  assert.match(text, /call the Mission Control `submit_work` tool with a summary/);
  assert.match(text, /- Ann/);
  assert.match(text, /- Bob/);
  assert.match(text, /You may commit\. Don't push/);
  // Real sessions described their test run in the summary, and lost two rounds to it.
  assert.match(text, /in its `evidence` list/);
  assert.match(text, /only describe in the summary don't count as evidence/);
  for (const kind of KINDS) {
    const delivered = prompt(kind, { submitWork: text });
    assert.doesNotMatch(delivered, /submit_workflow_evidence/, kind);
    // A scout's report is never committed, whoever reviews it.
    if (kind !== "scout") assert.doesNotMatch(delivered, /do not commit/i, `${kind} may commit`);
    assert.doesNotMatch(delivered, /Foreman/, `${kind} doesn't wait for Foreman`);
    assert.equal(delivered.split("## How this work is reviewed").length, 2, kind);
    assert.ok(delivered.indexOf("Do the work.") < delivered.indexOf("## How this work is reviewed"), kind);
  }
  assert.equal(f.v2.launchInstructions("not-a-workflow"), null);
});

test("with several repositories, a V2 task isn't told to push before its review", () => {
  const task = mkTask({
    id: "several", repoRoot: REPO, worktreePath: REPO, branch: "work",
    extraRepos: [{ repoRoot: "/repos/lib", worktreePath: "/repos/lib", branch: "work", provider: null, worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null }],
  });
  assert.match(intentWithRepoManifest(task), /Commit and push in each repository you change, and open ONE pull request/);
  const asked = intentWithRepoManifest(task, "", true);
  assert.doesNotMatch(asked, /[Cc]ommit and push|open ONE/);
  assert.match(asked, /ONE pull request of its own, once Mission Control asks you for\nit\./);
  assert.match(asked, /\/repos\/lib/);
});

test("every other task's prompt is what it was", () => {
  for (const kind of KINDS) {
    for (const workflowEvidence of [false, true]) {
      const before = prompt(kind, { workflowEvidence });
      assert.equal(prompt(kind, { workflowEvidence, submitWork: null }), before, kind);
      assert.doesNotMatch(before, /submit_work\b/, kind);
      assert.equal(before.includes(workflowEvidenceContractAppendix()), workflowEvidence, kind);
    }
  }
  assert.match(prompt("ship", {}), /do not commit, push/);
});

test("a session whose task names a V2 workflow has submit_work, whatever the preview says", async () => {
  const f = await createV2Fixture();
  const tools = (submits: boolean, mechanism: "mcp-client" | "installed-extension" | null) => withOperatorInputTools(null, mechanism, submits)?.tools ?? [];
  assert.ok(tools(true, "mcp-client").includes("submit_work"));
  assert.ok(!tools(false, "mcp-client").includes("submit_work"));
  assert.ok(!tools(true, null).includes("submit_work"));

  assert.equal(sessionSubmitsWork(null), true, "with the preview on any session can be bound later");
  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: false });
  try {
    assert.equal(sessionSubmitsWork(null), false);
    assert.equal(sessionSubmitsWork("not-a-workflow"), false);
    assert.equal(sessionSubmitsWork(f.workflow.workflowId), true);
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: true });
  }
});
