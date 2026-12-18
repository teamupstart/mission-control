import assert from "node:assert/strict";
import test from "node:test";

import { GOAL_OPERATOR_HANDOFF_ONLY } from "../src/shared/goal.ts";
import { automaticWrapupBlock, diffChangedPaths, diffReviewPaths } from "../src/server/foreman/wrapup-eligibility.ts";
import { PERSONA_REVIEW_BUG_INTENT, SYMPTOMS_ONLY_BUG_INTENT } from "./fixtures/foreman-bug-report-intents.ts";

function block(over: Partial<Parameters<typeof automaticWrapupBlock>[0]> = {}) {
  return automaticWrapupBlock({
    taskKind: "ship",
    workflowId: null,
    objective: "Implement retry handling in the uploader.",
    changedPaths: null,
    skipScoutWrapup: true,
    skipReviewArtifactWrapup: true,
    ...over,
  });
}

test("scout is an absolute automatic-wrap-up block", () => {
  const result = block({
    taskKind: "scout",
    objective: "Implement a production-ready change and open a pull request.",
    changedPaths: ["src/uploader.ts", "test/uploader.test.ts"],
  });

  assert.equal(result?.kind, "scout");
});

test("a resident is never wrapped up automatically, even when its objective reads as shippable", () => {
  const result = block({
    taskKind: "resident",
    workflowId: null,
    objective: "Begin your standing task. Implement the fix and open a pull request.",
  });
  assert.equal(result?.kind, "human_ended");
  assert.equal(result?.reason, "the linked resident task has no explicit Workflow");
});

test("chat stays human-ended unless an explicit Workflow is selected", () => {
  assert.equal(block({ taskKind: "chat", workflowId: null })?.kind, "human_ended");
  assert.equal(
    block({ taskKind: "chat", workflowId: "workflow-review" }),
    null,
    "an explicitly selected Workflow follows ordinary completion policy",
  );
  assert.equal(
    block({
      taskKind: "chat",
      workflowId: "workflow-review",
      objective: "Output: mockups",
    }),
    null,
    "the Workflow opt-in is the operator's decision that the output is reviewed",
  );
  assert.equal(
    block({
      taskKind: "chat",
      workflowId: "workflow-review",
      objective: "Output: mockups",
      changedPaths: ["docs/mockups/a.html"],
    })?.kind,
    "review_artifact",
    "the Workflow opt-in still passes through the diff backstop",
  );
});

test("an active Foreman Complete binding counts as a chat or resident task's explicit Workflow", () => {
  // The console bind chip attaches a binding without writing `task.workflowId`.
  for (const taskKind of ["chat", "resident"] as const) {
    assert.equal(block({ taskKind, workflowId: null, automaticBinding: true }), null, taskKind);
    const unbound = block({ taskKind, workflowId: null, automaticBinding: false });
    assert.equal(unbound?.kind, "human_ended", taskKind);
    assert.equal(unbound?.reason, `the linked ${taskKind} task has no explicit Workflow`, taskKind);
    assert.equal(block({ taskKind, workflowId: null })?.kind, "human_ended", `${taskKind}: omitted means false`);
  }
  // The binding opts the completion into review; it does not lift any other safeguard.
  assert.equal(
    block({ taskKind: "chat", workflowId: null, automaticBinding: true, changedPaths: ["docs/mockups/a.html"] })?.kind,
    "review_artifact",
  );
  assert.equal(
    block({ taskKind: "chat", workflowId: null, automaticBinding: true, objective: "Implement the fix. Do not open a PR." })?.kind,
    "operator_hold",
  );
});

test("automaticBinding changes no answer for kinds that never needed an explicit Workflow", () => {
  const cases = [
    { taskKind: "ship" as const, objective: "Implement retry handling in the uploader.", changedPaths: ["src/a.ts"] },
    { taskKind: "ship" as const, objective: "Implement it.", changedPaths: ["docs/mockups/a.html"] },
    { taskKind: "scout" as const, objective: "Investigate the uploader.", changedPaths: null },
    { taskKind: "scout" as const, objective: "Output: mockups", changedPaths: null, skipScoutWrapup: false },
    { taskKind: null, objective: "Output: mockups", changedPaths: null },
    { taskKind: "bugfix" as const, objective: "Fix it. Do not open a PR.", changedPaths: ["src/a.ts"] },
  ];
  for (const c of cases) {
    assert.deepEqual(block({ ...c, automaticBinding: true }), block({ ...c, automaticBinding: false }), JSON.stringify(c));
  }
});

test("the scout and review-artifact safeguards can be disabled independently", () => {
  assert.equal(
    block({
      taskKind: "scout",
      objective: "Implement the production-ready uploader.",
      skipScoutWrapup: false,
    }),
    null,
  );
  assert.equal(
    block({
      objective: "Output: mockups",
      changedPaths: ["docs/archive/mockups/uploader.html"],
      skipReviewArtifactWrapup: false,
    }),
    null,
  );

  assert.equal(
    block({
      taskKind: "scout",
      objective: "Output: mockups",
      skipScoutWrapup: false,
    })?.kind,
    "review_artifact",
    "the enabled artifact safeguard still applies to a scout",
  );
  assert.equal(
    block({
      taskKind: "scout",
      objective: "Output: mockups",
      skipReviewArtifactWrapup: false,
    })?.kind,
    "scout",
    "the enabled scout safeguard still applies to a review-artifact objective",
  );
});

test("an explicit mockup output is a non-shipping review artifact", () => {
  for (const objective of [
    "Explore the session layout.\n\nOutput: mockups",
    "Required deliverable: three wireframes and a recommendation",
    "Expected artifacts: an interactive prototype",
    "Output: design explorations",
    "Output: a plan for code changes",
    "Output: a report on code changes",
    "Output: an implementation plan",
    "Output: a report on implementation details",
    "Prepare a plan to implement the feature.\nOutput: mockups",
  ]) {
    assert.equal(block({ taskKind: null, objective })?.kind, "review_artifact", objective);
  }
});

test("a natural-language review-artifact request is blocked without an Output field", () => {
  for (const objective of [
    "Present at least three HTML mockups for the new session viewer.",
    "Present HTML mockups that reflect the existing source code.",
    "Write a report comparing the available approaches.",
    "Write a report on code changes.",
    "Prepare a migration plan for operator review.",
    "Prepare a plan to implement the feature.",
    "Research the current onboarding patterns.",
    "Analyze the competing session layouts.",
    "Audit the reset flow for gaps.",
    "Next, investigate why operators miss the queue.",
    "Compare the current onboarding patterns.",
    "Create mockups and deliver a recommendation.",
    "Write a report that explains how to implement the feature.",
    "Prepare an analysis describing how to update the dashboard.",
    "Write a report that explains how to submit a pull request.",
    "Review how the team currently opens pull requests.",
  ]) {
    assert.equal(block({ taskKind: null, objective })?.kind, "review_artifact", objective);
  }
});

test("mockup context does not block a task that also asks for implementation", () => {
  for (const objective of [
    "Use the approved mockup to implement the production-ready session viewer.",
    "Output: a working feature, code changes, and updated mockups",
    "Create mockups, then deliver the implementation.",
    "Create the mockups and implement them.",
    "Output: mockups\nOutput: source code",
    "Output: mockups and source code",
    "Output: wireframes and an updated React component",
    "Output: mockups plus unit tests",
    "Create a mockup viewer component.",
    "Implement the session viewer. Output: mockups",
    "Build an updated React component.\nDeliverables: wireframes",
    "Implement a research dashboard for onboarding patterns.",
    "Create mockups and update the dashboard UI.",
    "Research onboarding patterns, then refactor the dashboard.",
    "Investigate the login failure, then implement a fix.",
    "Write a report, then implement the feature.",
    "Review the code and submit a pull request.",
    "Audit the fix, then open a PR.",
    "Analyze the implementation; raise a pull request with any needed fixes.",
    "Review the finished work, then push the changes.",
  ]) {
    assert.equal(block({ taskKind: null, objective }), null, objective);
  }
});

test("an artifact-only diff is blocked, while a mixed implementation stays eligible", () => {
  assert.equal(
    block({ changedPaths: ["docs/archive/mockups/session/a.html", "docs/archive/mockups/session/b.html"] })?.kind,
    "review_artifact",
  );
  assert.equal(
    block({ changedPaths: ["docs/plans/session/plan.md", "docs/archive/mockups/session/a.html"] })?.kind,
    "review_artifact",
  );
  assert.equal(
    block({ changedPaths: ["docs/archive/mockups/session/a.html", "src/web/Session.tsx"] }),
    null,
  );
});

test("ordinary ship work remains eligible", () => {
  assert.equal(block(), null);
  assert.equal(block({ changedPaths: [] }), null);
  assert.equal(block({ taskKind: null, objective: null, changedPaths: null }), null);
});

/**
 * The plan kind's exemption, which is a requirement rather than a consequence.
 *
 * A plan task matches the review-artifact classifier TWICE over - "write a plan" is the
 * vocabulary its objective half matches, and a `docs/plans/**`-only diff is every path its
 * diff half matches - so the approved "offer ordinary wrap-up" decision is only delivered if
 * both halves are exempted. The reason a plan is not a review artifact in the sense this
 * setting means: a mockup is produced FOR a review and discarded, while a plan's landing on
 * the default branch is what releases the phase tasks that depend on its paths.
 */
test("a plan task is offered ordinary wrap-up, through both halves of the classifier", () => {
  // The objective half, which is the one that matters at the two call sites supplying no diff.
  assert.equal(block({ taskKind: "plan", objective: "Write a plan for the archives reading UI." }), null);
  assert.equal(block({ taskKind: "plan", objective: "Output: a plan" }), null);
  assert.equal(block({ taskKind: "plan", objective: "Prepare a migration plan for operator review." }), null);

  // The diff half, on the shape every plan task actually produces.
  assert.equal(
    block({
      taskKind: "plan",
      objective: "Plan the archives reading UI.",
      changedPaths: ["docs/plans/archives-ui/plan.md", "docs/plans/archives-ui/plan.html"],
    }),
    null,
  );
});

test("the exemption is keyed on the kind and did not weaken the classifier", () => {
  // THE negative case. Same objective, same diff, `ship` instead of `plan`: still blocked. A
  // classifier loosened rather than exempted would go green on the case above and quietly stop
  // retiring every mockup-only ship task in the fleet.
  const shipLikeAPlan = {
    objective: "Write a plan for the archives reading UI.",
    changedPaths: ["docs/plans/archives-ui/plan.md", "docs/plans/archives-ui/plan.html"],
  };
  assert.equal(block({ ...shipLikeAPlan, taskKind: "ship" })?.kind, "review_artifact");
  assert.equal(block({ ...shipLikeAPlan, taskKind: null })?.kind, "review_artifact");
  // And a scout still takes it too, on both halves - its own branch is separately switchable,
  // and an operator who turned that one off did not ask for this one to stop applying.
  assert.equal(
    block({ ...shipLikeAPlan, taskKind: "scout", skipScoutWrapup: false })?.kind,
    "review_artifact",
  );
});

test("the plan exemption does not reach past the review-artifact classifier", () => {
  // It exempts a plan from being retired as an ARTIFACT. It is not a blanket "never block a
  // plan", and the distinction is what keeps this a change to one classifier rather than to
  // the wrap-up boundary itself.
  assert.equal(
    block({ taskKind: "plan", objective: "Plan it.", skipReviewArtifactWrapup: false }),
    null,
    "with the safeguard off there was nothing to exempt from in the first place",
  );
});

// #1807: a recurring report mission whose prompt said "Do not open a PR" stopped concluding.
// The hold was answered before the review-artifact retirement, and both callers answer a hold
// by leaving the generation armed and recording nothing, so the run never left `running`.
test("an operator hold never masks a completion that is ineligible for any handoff", () => {
  const held = [
    "Write the weekly dependency report. Do not open a PR.",
    `Write the weekly dependency report.\n${GOAL_OPERATOR_HANDOFF_ONLY}`,
    "Write the weekly dependency report.\nOperator handoff restriction: no PR\nAutomatic handoff: operator only",
  ];
  // A session with no task, whose wording is the evidence of its output. A ship task's wording
  // is never read, so the same report under a ship kind is held instead (see below).
  for (const objective of held) {
    assert.equal(block({ taskKind: null, objective })?.kind, "review_artifact", objective);
  }
  assert.equal(
    block({ taskKind: "scout", objective: "Implement the fix. Do not open a PR." })?.kind,
    "scout",
  );
  assert.equal(
    block({ taskKind: "chat", objective: "Implement the fix. Do not open a PR." })?.kind,
    "human_ended",
  );
});

test("an operator hold still reserves a completion that would otherwise be handed off", () => {
  assert.equal(block({ objective: "Implement retry handling. Do not open a PR." })?.kind, "operator_hold");
  assert.equal(
    block({ objective: `Implement retry handling.\n${GOAL_OPERATOR_HANDOFF_ONLY}` })?.kind,
    "operator_hold",
  );
  assert.equal(block({ objective: "Do not open a PR." })?.kind, "operator_hold", "a hold with no deliverable");
  assert.equal(
    block({ objective: "Write the weekly dependency report. Do not open a PR.", skipReviewArtifactWrapup: false })?.kind,
    "operator_hold",
    "with the artifact safeguard off, a report is ordinary work and the hold applies",
  );
  assert.equal(
    block({ taskKind: "scout", objective: "Implement the fix. Do not open a PR.", skipScoutWrapup: false })?.kind,
    "operator_hold",
    "with the Scout safeguard off, a Scout is ordinary work and the hold applies",
  );
});

test("the hold's own annotation is not read as the deliverable", () => {
  // A contextual restriction quotes the operator's words, which can name a review artifact
  // ("until I review the plan") without the task being one.
  const objective = [
    "Implement retry handling in the uploader.",
    "Operator handoff restriction: Leave publication with me. Review the plan first.",
    GOAL_OPERATOR_HANDOFF_ONLY,
  ].join("\n");
  assert.equal(block({ objective })?.kind, "operator_hold");
});

/**
 * A ship or bugfix task's wording never decides it. The kind is the operator's statement of the
 * expected output, and the objective half of the classifier is text matching that runs before
 * any verifier, so its mistakes were silent and final.
 */
const BUG_REPORTS = [
  ["the persona-review task's intent", PERSONA_REVIEW_BUG_INTENT],
  ["a symptoms-only report opening sentences with Review, Compare and Study", SYMPTOMS_ONLY_BUG_INTENT],
] as const;

test("a bug report's wording no longer retires a ship or bugfix task's code change", () => {
  for (const [name, objective] of BUG_REPORTS) {
    // The fixtures are live: with no kind to answer for them, the text still reads as a review
    // request. What changed is which kinds are asked, not what the text matcher sees.
    assert.equal(block({ taskKind: null, objective })?.kind, "review_artifact", `${name}, no task`);
    for (const taskKind of ["ship", "bugfix"] as const) {
      for (const workflowId of [null, "builtin-workflow:no-mistakes-review"]) {
        assert.equal(
          block({
            taskKind,
            workflowId,
            objective,
            changedPaths: ["src/server/workflows/persona-runner.ts", "test/persona-runner.test.ts"],
          }),
          null,
          `${name}, ${taskKind}, workflow ${workflowId ?? "none"}`,
        );
        assert.equal(block({ taskKind, workflowId, objective, changedPaths: null }), null);
      }
    }
  }
});

test("an explicit Output contract does not retire a ship or bugfix task either", () => {
  for (const taskKind of ["ship", "bugfix"] as const) {
    assert.equal(block({ taskKind, objective: "Output: mockups" }), null, taskKind);
    assert.equal(block({ taskKind, objective: "Write a report on code changes." }), null, taskKind);
  }
});

test("a ship or bugfix diff made only of review artifacts is still retired by the path backstop", () => {
  for (const taskKind of ["ship", "bugfix"] as const) {
    for (const changedPaths of [
      ["docs/mockups/session/a.html", "docs/mockups/session/b.html"],
      ["docs/plans/session/plan.md"],
      ["docs/plans/session/plan.md", "docs/mockups/session/a.html"],
    ]) {
      const result = block({ taskKind, objective: PERSONA_REVIEW_BUG_INTENT, changedPaths });
      assert.equal(result?.kind, "review_artifact", `${taskKind}: ${changedPaths.join(", ")}`);
      assert.equal(result?.reason, "the completed diff contains only review artifacts");
      // With a Workflow attached too: it says the output is reviewed, not what the output is.
      assert.equal(
        block({ taskKind, workflowId: "builtin-workflow:no-mistakes-review", objective: "Fix it.", changedPaths })?.kind,
        "review_artifact",
      );
    }
    // The backstop is the safeguard's, so the operator's off switch still governs it.
    assert.equal(
      block({ taskKind, changedPaths: ["docs/mockups/a.html"], skipReviewArtifactWrapup: false }),
      null,
    );
  }
});

test("scout and kindless sessions are classified by their wording as before", () => {
  // Scout: its own safeguard answers first; with that one off, the wording still retires it.
  assert.equal(block({ taskKind: "scout", objective: "Review the auth module for bugs." })?.kind, "scout");
  assert.equal(
    block({ taskKind: "scout", objective: "Review the auth module for bugs.", skipScoutWrapup: false })?.kind,
    "review_artifact",
  );
  assert.equal(
    block({ taskKind: "scout", objective: PERSONA_REVIEW_BUG_INTENT, skipScoutWrapup: false })?.kind,
    "review_artifact",
  );
  assert.equal(block({ taskKind: null, objective: "Review the auth module for bugs." })?.kind, "review_artifact");
});

test("plan, document, pipeline and resident keep their answers", () => {
  const mockupDiff = ["docs/mockups/a.html"];
  for (const taskKind of ["plan", "document", "pipeline"] as const) {
    assert.equal(block({ taskKind, objective: "Output: mockups", changedPaths: mockupDiff }), null, taskKind);
  }
  assert.equal(block({ taskKind: "resident", objective: "Output: mockups" })?.kind, "human_ended");
});

test("a ship task's report under a no-PR instruction is held, not retired", () => {
  // The kind says it ships, so its wording cannot retire it; the operator's hold reserves the
  // handoff instead. A report mission that should conclude on its own is a Scout.
  assert.equal(
    block({ objective: "Write the weekly dependency report. Do not open a PR." })?.kind,
    "operator_hold",
  );
  assert.equal(
    block({ taskKind: "scout", objective: "Write the weekly dependency report. Do not open a PR." })?.kind,
    "scout",
  );
});

test("a chat with a Workflow is judged by its diff, never by its wording", () => {
  // Operator addition: a chat gets automatic wrap-up only once a Workflow is attached, which is
  // the operator's decision that its output is reviewed.
  const workflowId = "builtin-workflow:no-mistakes-review";
  for (const objective of [PERSONA_REVIEW_BUG_INTENT, "Review the auth module for bugs."]) {
    assert.equal(block({ taskKind: "chat", workflowId, objective }), null, objective);
    assert.equal(
      block({ taskKind: "chat", workflowId, objective, changedPaths: ["src/auth.ts"] }),
      null,
      objective,
    );
    // Without a Workflow the chat is still the human's to end, whatever it says.
    assert.equal(block({ taskKind: "chat", workflowId: null, objective })?.kind, "human_ended", objective);
  }
  assert.equal(
    block({ taskKind: "chat", workflowId, objective: "Fix it.", changedPaths: ["docs/plans/x/plan.md"] })?.kind,
    "review_artifact",
    "the diff backstop still applies to a chat",
  );
});

/** Real `git diff` shapes: a text edit, a binary add, a deletion and a rename. */
const GIT_DIFF = {
  text: (path: string) =>
    `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`,
  binaryAdd: (path: string) =>
    `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..3333333\nBinary files /dev/null and b/${path} differ\n`,
  deletion: (path: string) =>
    `diff --git a/${path} b/${path}\ndeleted file mode 100644\nindex 4444444..0000000\n--- a/${path}\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n`,
  rename: (from: string, to: string) =>
    `diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`,
};

/** What `git diff` writes for `docs/mockups/café.html` with `core.quotePath` left on. */
const QUOTED_MOCKUP_DIFF = [
  'diff --git "a/docs/mockups/caf\\303\\251.html" "b/docs/mockups/caf\\303\\251.html"',
  "new file mode 100644",
  "index 0000000..5555555",
  "--- /dev/null",
  '+++ "b/docs/mockups/caf\\303\\251.html"',
  "@@ -0,0 +1 @@",
  "+<p>mockup</p>",
  "",
].join("\n");

test("the changed paths include binary, deleted and renamed files, not only `+++ b/` headers", () => {
  assert.deepEqual(
    diffChangedPaths([
      GIT_DIFF.text("src/a.ts"),
      GIT_DIFF.binaryAdd("docs/mockups/idle-rail.png"),
      GIT_DIFF.deletion("src/old.ts"),
      GIT_DIFF.rename("src/before.ts", "src/after.ts"),
    ].join("")),
    ["src/a.ts", "docs/mockups/idle-rail.png", "src/old.ts", "src/before.ts", "src/after.ts"],
  );
  // Text with no git file headers still yields every `+++ b/` path, as before.
  assert.deepEqual(diffChangedPaths("--- a/x.ts\n+++ b/x.ts\n--- a/y.ts\n+++ b/y.ts\n"), ["x.ts", "y.ts"]);
  assert.deepEqual(diffChangedPaths(""), []);
});

test("a ship task's binary-only mockup diff is retired by the backstop, and source changes are not", () => {
  for (const taskKind of ["ship", "bugfix"] as const) {
    const pngOnly = diffChangedPaths(GIT_DIFF.binaryAdd("docs/mockups/idle-rail.png"));
    assert.equal(block({ taskKind, objective: "Fix it.", changedPaths: pngOnly })?.kind, "review_artifact", taskKind);
    // A binary source asset outside the artifact paths is a shippable change.
    const asset = diffChangedPaths(GIT_DIFF.binaryAdd("src/web/assets/logo.png"));
    assert.equal(block({ taskKind, objective: "Fix it.", changedPaths: asset }), null, taskKind);
    // Deleting source code while adding a mockup is not an artifact-only change.
    const mixed = diffChangedPaths(GIT_DIFF.deletion("src/old.ts") + GIT_DIFF.binaryAdd("docs/mockups/a.png"));
    assert.equal(block({ taskKind, objective: "Fix it.", changedPaths: mixed }), null, taskKind);
  }
});

test("git-quoted paths are decoded, and a quoted mockup-only diff is still retired", () => {
  assert.deepEqual(diffChangedPaths(QUOTED_MOCKUP_DIFF), ["docs/mockups/café.html"]);
  assert.deepEqual(
    diffChangedPaths('diff --git "a/docs/mockups/a\\"b.png" "b/docs/mockups/a\\"b.png"\nBinary files /dev/null and "b/docs/mockups/a\\"b.png" differ\n'),
    ['docs/mockups/a"b.png'],
  );
  for (const taskKind of ["ship", "bugfix"] as const) {
    const quoted = diffChangedPaths(QUOTED_MOCKUP_DIFF);
    assert.equal(block({ taskKind, objective: "Fix it.", changedPaths: quoted })?.kind, "review_artifact", taskKind);
    // The unquoted control: the same mockup with an ASCII name retires the same way.
    const plain = diffChangedPaths(GIT_DIFF.text("docs/mockups/cafe.html"));
    assert.equal(block({ taskKind, objective: "Fix it.", changedPaths: plain })?.kind, "review_artifact", taskKind);
  }
});

test("a rename counts both ends, so moving source into a mockup path is not artifact-only", () => {
  const intoMockups = diffChangedPaths(GIT_DIFF.rename("src/view.html", "docs/mockups/view.html"));
  assert.deepEqual(intoMockups, ["src/view.html", "docs/mockups/view.html"]);
  assert.equal(block({ objective: "Fix it.", changedPaths: intoMockups }), null);
  // A rename between two artifact paths is still artifact-only.
  const withinMockups = diffChangedPaths(GIT_DIFF.rename("docs/mockups/a.html", "docs/mockups/b.html"));
  assert.equal(block({ objective: "Fix it.", changedPaths: withinMockups })?.kind, "review_artifact");
});

test("hunk content that looks like a header is not read as a path", () => {
  const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n--- a/docs/mockups/x.html\n+++ b/docs/mockups/y.html\n";
  assert.deepEqual(diffChangedPaths(patch), ["src/a.ts"]);
});

// The next fixtures are `git diff` output, captured verbatim from git 2.54.
const BINARY_WITH_AND = (prefixes: boolean) => {
  const [a, b] = prefixes ? ["a/", "b/"] : ["", ""];
  const path = "src/design-mockup and diagram.png";
  return `diff --git ${a}${path} ${b}${path}\nindex bdc955b..8835708 100644\nBinary files ${a}${path} and ${b}${path} differ\n`;
};

test("a binary file whose name holds ' and ' keeps its whole name", () => {
  for (const prefixes of [true, false]) {
    const paths = diffChangedPaths(BINARY_WITH_AND(prefixes));
    assert.deepEqual(paths, ["src/design-mockup and diagram.png"], `prefixes: ${prefixes}`);
    // A tracked mockup image modified on its own is artifact-only, so it is retired.
    for (const taskKind of ["ship", "bugfix"] as const) {
      assert.equal(block({ taskKind, objective: "Fix it.", changedPaths: paths })?.kind, "review_artifact", taskKind);
    }
  }
  // An added binary whose name holds ' and ' still splits at the `/dev/null` side.
  assert.deepEqual(
    diffChangedPaths("diff --git a/x and y.png b/x and y.png\nnew file mode 100644\nBinary files /dev/null and b/x and y.png differ\n"),
    ["x and y.png"],
  );
});

test("a real one-letter directory survives a no-prefix diff, and a prefixed one is stripped once", () => {
  // `git -c diff.noprefix=true diff` and plain `git diff` for an added `i/logo.png`.
  const noprefix = "diff --git i/logo.png i/logo.png\nnew file mode 100644\nindex 0000000..3333333\nBinary files /dev/null and i/logo.png differ\n";
  assert.deepEqual(diffReviewPaths(noprefix), ["i/logo.png"]);
  assert.deepEqual(diffReviewPaths(GIT_DIFF.binaryAdd("i/logo.png")), ["i/logo.png"]);
  const noprefixText = "diff --git i/app.ts i/app.ts\nindex 1111111..2222222 100644\n--- i/app.ts\n+++ i/app.ts\n@@ -1 +1 @@\n-old\n+new\n";
  assert.deepEqual(diffReviewPaths(noprefixText), ["i/app.ts"]);
  assert.deepEqual(diffReviewPaths(GIT_DIFF.text("i/app.ts")), ["i/app.ts"]);
});

test("a mode-only change is named under `diff.noprefix` and mnemonic prefixes", () => {
  const noprefix = [
    "diff --git docs/mockups/a.html docs/mockups/a.html",
    "index 28ce6a8..8ba3a16 100644",
    "--- docs/mockups/a.html",
    "+++ docs/mockups/a.html",
    "@@ -1 +1 @@",
    "-m",
    "+n",
    "diff --git src/run.sh src/run.sh",
    "old mode 100644",
    "new mode 100755",
    "",
  ].join("\n");
  assert.deepEqual(diffReviewPaths(noprefix), ["docs/mockups/a.html", "src/run.sh"]);
  // The source mode change makes the diff mixed, so it is not retired.
  for (const taskKind of ["ship", "bugfix"] as const) {
    assert.equal(block({ taskKind, objective: "Fix it.", changedPaths: diffReviewPaths(noprefix) }), null, taskKind);
  }
  assert.deepEqual(diffReviewPaths("diff --git i/src/run.sh w/src/run.sh\nold mode 100644\nnew mode 100755\n"), ["src/run.sh"]);
  assert.deepEqual(diffReviewPaths("diff --git a/src/run.sh b/src/run.sh\nold mode 100644\nnew mode 100755\n"), ["src/run.sh"]);
});

test("a diff with a file block no header names is never classified", () => {
  const patch = GIT_DIFF.text("docs/mockups/a.html") + "diff --git src/one.sh src/other.sh\nold mode 100644\nnew mode 100755\n";
  assert.equal(diffReviewPaths(patch), null);
  // The listing still reports what it could read.
  assert.deepEqual(diffChangedPaths(patch), ["docs/mockups/a.html"]);
  for (const taskKind of ["ship", "bugfix"] as const) {
    assert.equal(block({ taskKind, objective: "Fix it.", changedPaths: diffReviewPaths(patch) }), null, taskKind);
  }
});
