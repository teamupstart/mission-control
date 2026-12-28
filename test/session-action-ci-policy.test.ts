import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { conversationText } from "../src/server/harness/claude/scaffolding.ts";
import { BUILTIN_SESSION_ACTION_SOURCES } from "../src/server/workflows/builtin-session-actions.generated.ts";
import { hasObsoletePublicationInstructions, renderPrHandoff, renderSessionAction } from "../src/server/workflows/feedback.ts";
import { WORKFLOW_LIMITS } from "../src/shared/workflow.ts";

const legacyPrompt = "# Pull Request\n\nOpening it is the whole job; this run's final gate reviews it afterwards.\n";
const packet = {
  origin: { kind: "run" as const, workflowName: "Review", workflowVersion: 15, runId: "run-1", repoRoot: "/repo" },
  actionName: "Publish reviewed work",
  promptMarkdown: legacyPrompt,
  skillCommand: "/pull-request",
  workflowEvidence: true,
};
const reviewedPullRequest = { kind: "reviewed", scope: { episode: "episode",
  repoSlot: "repo-01", repoRoot: "/repo", checkout: "/worktree",
} } as const;

test("CI policy extends a frozen PR stopping instruction without rewriting it", () => {
  const result = renderSessionAction({ ...packet, completionKind: "pull_request", pullRequestCi: true });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.payload.startsWith("/pull-request\n"));
  assert.ok(result.payload.endsWith(legacyPrompt));
  assert.ok(result.payload.indexOf("## Workflow pull request CI follow-through") < result.payload.indexOf(legacyPrompt));
  assert.match(result.payload, /extends.*stopping point/);
  assert.match(result.payload, /pending checks/);
  assert.match(result.payload, /same branch/);
  assert.match(result.payload, /tests specific to the failure/);
  assert.match(result.payload, /Do not rerun the full local test suite/);
  assert.match(result.payload, /newly pushed head/);
  assert.match(result.payload, /absent or unavailable/);
  assert.match(result.payload, /concrete external blocker/);
  assert.match(result.payload, /does not authorize merge/);
  assert.match(result.payload, /review comments remain/);
  assert.equal(result.payloadSha256, createHash("sha256").update(result.payload).digest("hex"));
});

test("CI policy is absent when disabled, omitted, or outside a workflow", () => {
  for (const input of [
    packet,
    { ...packet, completionKind: "pull_request" as const, pullRequestCi: false },
    { ...packet, completionKind: "session_turn" as const, pullRequestCi: true },
    { ...packet, completionKind: "pull_request" as const, pullRequestCi: true, origin: { kind: "session" as const, sessionId: "session-1" } },
  ]) {
    const result = renderSessionAction(input);
    assert.equal(result.ok, true);
    if (result.ok) assert.doesNotMatch(result.payload, /Workflow pull request CI follow-through/);
  }
});

test("PR policy reaches frozen actions without changing their authored prompt or allowing CI promotion", () => {
  const result = renderSessionAction({ ...packet, completionKind: "pull_request", pullRequestCi: true });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.payload.endsWith(legacyPrompt));
  assert.equal(conversationText(result.payload), result.payload.trim(), "the transcript must retain the confirmed packet text");
  assert.match(result.payload, /Immediately before creating each PR, call Mission Control's `get_pull_request_policy`/);
  assert.match(result.payload, /`alwaysDraftPr` is `true`/);
  assert.match(result.payload, /-F draft=true/);
  assert.match(result.payload, /Only the human may promote/);
  assert.match(result.payload, /including during CI repairs or to satisfy a workflow gate/);
  assert.match(result.payload, /If the tool is unavailable or returns\s+an error, stop/);
  assert.match(result.payload, /Update an existing PR without changing its draft or ready status/);
  const ordinary = renderSessionAction(packet);
  assert.equal(ordinary.ok, true);
  if (ordinary.ok) assert.doesNotMatch(ordinary.payload, /Pull request creation policy/);
});

test("CI instructions count toward the whole-packet size limit", () => {
  const publication = { ...packet, completionKind: "pull_request" } as const;
  const empty = renderSessionAction({ ...publication, promptMarkdown: "" });
  assert.equal(empty.ok, true);
  if (!empty.ok) return;
  const promptMarkdown = "x".repeat(WORKFLOW_LIMITS.sessionActionPacketBytes - Buffer.byteLength(empty.payload));
  assert.equal(renderSessionAction({ ...publication, promptMarkdown }).ok, true);
  const withCi = renderSessionAction({ ...publication, promptMarkdown, pullRequestCi: true });
  assert.equal(withCi.ok, false);
  if (!withCi.ok) assert.ok(withCi.bytes > withCi.limit);
});

test("a maximum authored prompt still fits with authorization and CI instructions", () => {
  const promptMarkdown = "x".repeat(WORKFLOW_LIMITS.sessionActionPromptBytes);
  const result = renderSessionAction({
    ...packet,
    actionName: "界".repeat(WORKFLOW_LIMITS.sessionActionName),
    origin: {
      ...packet.origin,
      runId: "00000000-0000-4000-8000-000000000001",
      workflowName: "界".repeat(WORKFLOW_LIMITS.workflowName),
      repoRoot: `/${"界".repeat(WORKFLOW_LIMITS.checkRepoRoot - 1)}`,
    },
    skillCommand: `/${"s".repeat(WORKFLOW_LIMITS.sessionActionSkillId)}`,
    promptMarkdown,
    pullRequestCi: true,
    completionKind: "pull_request",
    reviewedPullRequest,
  });
  assert.equal(result.ok, true, "CI policy must not make existing maximum-size actions undeliverable");
  if (!result.ok) return;
  assert.ok(result.payload.endsWith(promptMarkdown));
  assert.ok(Buffer.byteLength(result.payload) <= WORKFLOW_LIMITS.sessionActionPacketBytes);
});

test("both workflow handoffs use the reviewed checkout slot for both reads and the binding slot for legacy policy", () => {
  for (const review of [reviewedPullRequest, { kind: "legacy" }] as const) {
    const shared = { bindingPullRequestRepoSlot: "repo-02", reviewedPullRequest: review };
    const action = renderSessionAction({ ...packet, ...shared, completionKind: "pull_request" });
    assert.ok(action.ok);
    const inspector = renderPrHandoff({ ...packet.origin, ...shared, originalGoal: "Describe the change",
      skillCommand: packet.skillCommand, workflowEvidence: true });
    for (const payload of [action.payload, inspector.payload]) {
      if (review.kind === "reviewed") {
        assert.match(payload, /Pass repoSlot repo-01 to get_pull_request_policy before creation/);
        assert.doesNotMatch(payload, /repo-02/);
        assert.equal(payload.match(/get_pull_request_writing/g)?.length, 1);
        assert.match(payload, /operation publish and repoSlot repo-01.*Before editing an existing pull request, pass its pullRequestUrl on that read/);
      } else {
        assert.match(payload, /operation publish and repoSlot repo-02/);
        assert.match(payload, /Pass repoSlot repo-02 to get_pull_request_policy before creation/);
      }
    }
  }
});

test("no-change workflow packets leave out publication, base and CI guidance", () => {
  const shared = {
    reviewedPullRequest: { kind: "unchanged" } as const,
    bindingPullRequestRepoSlot: "repo-01",
    stackInstruction: "Create the pull request on staging.",
  };
  const promptMarkdown = BUILTIN_SESSION_ACTION_SOURCES.find(source => source.slug === "pull-request")!.promptMarkdown;
  assert.match(promptMarkdown, /Commit everything that was reviewed, push the branch, and open the pull request/);
  const action = renderSessionAction({
    ...packet, ...shared, promptMarkdown, completionKind: "pull_request", pullRequestCi: true,
  });
  assert.ok(action.ok);
  assert.equal(action.payload, [
    "Mission Control session action: Publish reviewed work",
    "Workflow: Review v15",
    "Run: run-1",
    "Repository: /repo",
    "",
    "The reviewed checkout had no changes to publish. Return a no-change result and leave GitHub untouched.",
  ].join("\n"));
  const inspector = renderPrHandoff({ ...packet.origin, ...shared, originalGoal: "Describe the change",
    skillCommand: packet.skillCommand, workflowEvidence: true });
  for (const payload of [action.payload, inspector.payload]) {
    assert.match(payload, /Return a no-change result and leave GitHub untouched/);
    assert.doesNotMatch(payload, /get_pull_request_policy|get_pull_request_writing|publication verification|repair mismatches|CI follow-through|Create the pull request on staging|Prepare the reviewed work for|push it, and (?:open|create or update)/);
  }
});

test("custom actions receive reviewed writing guidance without publication instructions", () => {
  const promptMarkdown = "Summarize the reviewed work.";
  for (const review of [reviewedPullRequest, { kind: "legacy" }, { kind: "unchanged" }] as const) {
    const action = renderSessionAction({
      ...packet, promptMarkdown, reviewedPullRequest: review, completionKind: "session_turn",
      bindingPullRequestRepoSlot: "repo-02", pullRequestCi: true, stackInstruction: "Open it on staging.",
    });
    assert.ok(action.ok);
    assert.ok(action.payload.startsWith("/pull-request\n"));
    assert.ok(action.payload.endsWith(promptMarkdown));
    assert.doesNotMatch(action.payload, /operation publish|get_pull_request_policy|pullRequestUrl|read back|leave GitHub untouched|CI follow-through|Open it on staging/i);
    if (review.kind !== "unchanged") {
      assert.match(action.payload, /get_pull_request_writing using version 1, operation draft and repoSlot repo-02/);
    }
    if (review.kind === "unchanged") assert.doesNotMatch(action.payload, /get_pull_request_writing/);
  }
});

test("publication verification reaches frozen PR actions on creation and update", () => {
  const result = renderSessionAction({ ...packet, completionKind: "pull_request" });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.payload.endsWith(legacyPrompt));
  assert.match(result.payload, /After creating or updating the PR, read back/);
  assert.match(result.payload, /published title and body/);
  assert.match(result.payload, /required deviation notes/);
  assert.match(result.payload, /Verify required notes posted in a comment by reading back that comment/);
  assert.match(result.payload, /call `report_blocker` for missing proof/);
  assert.match(result.payload, /If read-back is unavailable, report the blocker instead of claiming verification/);
  assert.match(result.payload, /Return the verified PR URL/);
  assert.match(result.payload, /A local draft or a successful create\/edit command alone is not publication proof/);
  assert.match(result.payload, /For authorized writes, repair mismatches and verify again before reporting completion/);
  const ordinary = renderSessionAction(packet);
  assert.equal(ordinary.ok, true);
  if (ordinary.ok) assert.doesNotMatch(ordinary.payload, /After creating or updating the PR, read back/);
});

test("cached draft policies are retired without blocking a frozen action or goal that quotes them", () => {
  const old = "## Reviewed pull request draft for repo-01";
  const frozen = renderSessionAction({ ...packet, promptMarkdown: old, completionKind: "pull_request", reviewedPullRequest });
  assert.ok(frozen.ok);
  assert.match(frozen.payload, /Override frozen draft and formatting instructions/);
  assert.equal(hasObsoletePublicationInstructions(frozen.payload, old), false);
  assert.equal(hasObsoletePublicationInstructions("Publish\nOriginal user goal:\n" + old), false);
  const appendix = "## Prepare the pull request draft for review\nFor each issued repository with changes, stage it.";
  const repair = "Inspector repair\nOriginal user goal:\n" + appendix + "\n\nWorkflow: Review v1\nRun: example\nFindings";
  assert.equal(hasObsoletePublicationInstructions(repair), false);
  assert.equal(hasObsoletePublicationInstructions(repair + "\n\n" + appendix), true);
  assert.equal(hasObsoletePublicationInstructions(old + "\n" + legacyPrompt, legacyPrompt), true);
});
