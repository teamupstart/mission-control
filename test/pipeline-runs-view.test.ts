import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ENGINEER_STEP_NAMES,
  PIPELINE_RUN_GROUPS,
  PIPELINE_STEPS,
  pipelineRepoKey,
  pipelineRunKeyOf,
  type PipelineCommission,
  type PipelineGateVerdict,
  type PipelineRepoStatus,
  type PipelineRun,
} from "../src/shared/pipeline.ts";
import {
  PIPELINE_GROUP_ORDER,
  pipelineAttempts,
  pipelineCommissionBlocker,
  pipelineCommissionLine,
  pipelineEyebrow,
  pipelineFeatureProgress,
  pipelineKickbackRule,
  pipelineLeadRun,
  pipelinePhaseStatus,
  pipelinePhaseMeter,
  pipelineRail,
  pipelineRunForCommission,
  pipelineRunLine,
  pipelineStrip,
  pipelineVerdictStatus,
} from "../src/web/pipelines/pipeline-run-model.ts";
import { resolvePipelineFeatureSelection } from "../src/web/pipelines/pipeline-feature-selection.ts";
import { PipelineActions } from "../src/web/pipelines/PipelineActions.tsx";
import { PipelineRunView } from "../src/web/pipelines/PipelineRunView.tsx";
import { PipelineRuns } from "../src/web/pipelines/PipelineRuns.tsx";
import { fetchPipelineRepos, fetchPipelineRunDetail } from "../src/web/lib/api.ts";

// What is at stake: the Pipelines detail is a picture of a run somebody is about to act on,
// drawn from an engine Mission Control does not own. Three things have to hold whatever that
// engine reports next.
//
//  1. Nothing is invented. Attempts ARE recorded kickbacks, the eyebrow's position is counted
//     over the run's own steps, and a gate that says "skipped" is never drawn as a pass.
//  2. Nothing is dropped. A step this build has no entry for is rendered, in the state the
//     engine reported, after every step it does know.
//  3. The strip is the workflow diagram's grammar rather than a lookalike, so the two cannot
//     drift into two dialects.
//
// The render assertions are `renderToStaticMarkup` because what they pin is markup SHAPE -
// which class the strip's cards carry, and that a skipped step wears the same disabled
// treatment a disabled command does. What a person can reach and read is `e2e/`'s question.

function run(over: Partial<PipelineRun> = {}): PipelineRun {
  return {
    provider: "ai-conductor",
    repoRoot: "/repo/demo",
    slug: "add-widgets",
    worktree: "/repo/demo/.worktrees/add-widgets",
    tier: "M",
    track: "product",
    steps: [
      { name: "worktree", state: "done" },
      { name: "memory", state: "done" },
      { name: "explore", state: "in_progress" },
    ],
    lastStep: "explore",
    halt: null,
    group: "building",
    prUrl: null,
    costTokens: null,
    updatedAt: 1_700_000_000_000,
    ...over,
  };
}

function verdict(over: Partial<PipelineGateVerdict> = {}): PipelineGateVerdict {
  return {
    step: "plan",
    satisfied: true,
    reason: null,
    checkedAt: 1_700_000_000_000,
    kickbackFrom: null,
    skipped: false,
    ...over,
  };
}

function repo(over: Partial<PipelineRepoStatus> = {}): PipelineRepoStatus {
  return {
    provider: "ai-conductor",
    repoRoot: "/repo/demo",
    daemon: "running",
    runs: 0,
    halted: 0,
    lastReadAt: 1_700_000_000_000,
    error: null,
    ...over,
  };
}

function commission(over: Partial<PipelineCommission> = {}): PipelineCommission {
  return {
    id: "commission-1",
    taskId: "task-1",
    provider: "ai-conductor",
    repoRoot: "/repo/demo",
    correlationId: "correlation-1",
    lifecycle: "awaiting_spec_merge",
    attempts: [{
      attempt: 1,
      origin: "mission_control",
      launchKey: "launch-1",
      engineerRunId: "engineer-1",
      previousEngineerRunId: null,
      providerRevision: 3,
      state: "settled",
      terminalReason: "awaiting_spec_merge",
      evidenceCommit: null,
      evidenceCommitProvenance: null,
      evidenceFrozenAt: null,
      updatedAt: 1_700_000_000_000,
    }],
    activeAttempt: 1,
    steps: ENGINEER_STEP_NAMES.map((name) => ({ name, state: "done" })),
    currentStep: null,
    tier: "M",
    track: "product",
    project: "mission-control",
    authoringWorktree: "/repo/demo/.worktrees/spec",
    authoringBranch: "plan/add-widgets",
    planSlug: "add-widgets",
    handoff: {
      planSlug: "add-widgets",
      branch: "plan/add-widgets",
      prUrl: "https://github.com/example/repo/pull/42",
      outcome: "pr_opened",
    },
    linkedRun: {
      provider: "ai-conductor",
      repoRoot: "/repo/demo",
      slug: "add-widgets",
    },
    error: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...over,
    blocker: over.blocker ?? null,
  };
}

test("feature selection resolves explicit and fallback sources in precedence order", () => {
  const featureRun = run();
  const otherRun = run({
    slug: "other-feature",
    worktree: "/repo/demo/.worktrees/other-feature",
  });
  const featureCommission = commission();
  const otherCommission = commission({
    id: "commission-2",
    taskId: "task-2",
    correlationId: "correlation-2",
    planSlug: "other-feature",
    linkedRun: {
      provider: otherRun.provider,
      repoRoot: otherRun.repoRoot,
      slug: otherRun.slug,
    },
  });
  const common = {
    runs: [featureRun, otherRun],
    commissions: [featureCommission, otherCommission],
  };

  assert.deepEqual(resolvePipelineFeatureSelection({
    ...common,
    addressedRun: otherRun,
    fallbackRun: featureRun,
    hasSelectedRunAddress: true,
    selectedCommissionId: featureCommission.id,
  }), {
    activeRun: otherRun,
    activeCommission: otherCommission,
  }, "an addressed run wins and re-pairs commission evidence by exact identity");

  assert.deepEqual(resolvePipelineFeatureSelection({
    ...common,
    addressedRun: null,
    fallbackRun: otherRun,
    hasSelectedRunAddress: false,
    selectedCommissionId: featureCommission.id,
  }), {
    activeRun: featureRun,
    activeCommission: featureCommission,
  }, "a selected commission suppresses the fleet fallback and crosses its own handoff");

  assert.deepEqual(resolvePipelineFeatureSelection({
    ...common,
    addressedRun: null,
    fallbackRun: otherRun,
    hasSelectedRunAddress: false,
    selectedCommissionId: null,
  }), {
    activeRun: otherRun,
    activeCommission: otherCommission,
  }, "the bare tab uses the fleet fallback and resolves its paired commission");

  assert.deepEqual(resolvePipelineFeatureSelection({
    runs: [],
    commissions: [featureCommission],
    addressedRun: null,
    fallbackRun: null,
    hasSelectedRunAddress: false,
    selectedCommissionId: null,
  }), {
    activeRun: null,
    activeCommission: featureCommission,
  }, "the first commission is the final bare-tab fallback");

  assert.deepEqual(resolvePipelineFeatureSelection({
    ...common,
    addressedRun: null,
    fallbackRun: otherRun,
    hasSelectedRunAddress: false,
    selectedCommissionId: "missing-commission",
  }), {
    activeRun: null,
    activeCommission: null,
  }, "an unknown commission selection does not fall through to another feature");

  assert.deepEqual(resolvePipelineFeatureSelection({
    ...common,
    addressedRun: null,
    fallbackRun: otherRun,
    hasSelectedRunAddress: true,
    selectedCommissionId: featureCommission.id,
  }), {
    activeRun: null,
    activeCommission: null,
  }, "an unresolved run address does not revive stale commission state");
});

test("a commission reader continues its meter from the observed implementation run", () => {
  const implementation = run({
    steps: [
      { name: "worktree", state: "done" },
      { name: "build", state: "in_progress" },
      { name: "finish", state: "pending" },
    ],
    lastStep: "build",
  });
  const html = renderToStaticMarkup(createElement(PipelineRuns, {
    runs: [implementation],
    commissions: [commission()],
    selectedCommissionId: "commission-1",
    onSelectCommission: () => undefined,
    selected: null,
    onSelect: () => undefined,
    onOpenSettings: () => undefined,
  }));

  assert.match(html, /class="tpm-now workflow-running">BUILD · Build · step 2 of 3</);
  assert.doesNotMatch(html, />Awaiting spec merge</);
});

test("a linked feature composes commission and run evidence from either selection", () => {
  const implementation = run({
    steps: [
      { name: "worktree", state: "done" },
      { name: "build", state: "in_progress" },
      { name: "finish", state: "pending" },
    ],
    lastStep: "build",
  });
  const render = (selectedCommissionId: string | null, selected: {
    repoKey: string;
    slug: string;
  } | null) => renderToStaticMarkup(createElement(PipelineRuns, {
    runs: [implementation],
    commissions: [commission()],
    selectedCommissionId,
    onSelectCommission: () => undefined,
    selected,
    onSelect: () => undefined,
    onOpenSettings: () => undefined,
  }));

  for (const html of [
    render("commission-1", null),
    render(null, {
      repoKey: pipelineRepoKey(implementation.provider, implementation.repoRoot),
      slug: implementation.slug,
    }),
  ]) {
    assert.match(html, /aria-label="Engineer attempts"/);
    assert.match(html, /aria-label="Specification handoff"/);
    assert.match(html, /aria-label="Pipeline for add-widgets"/);
    assert.match(html, /aria-label="Gate verdicts"/);
    assert.match(html, />Park</);
  }
});

test("a directly selected run ignores a stale commission selection", () => {
  const selectedRun = run({
    slug: "other-feature",
    worktree: "/repo/demo/.worktrees/other-feature",
  });
  const selectedCommission = commission({
    id: "commission-2",
    taskId: "task-2",
    correlationId: "correlation-2",
    planSlug: "other-feature",
    authoringBranch: "plan/other-feature",
    handoff: {
      planSlug: "other-feature",
      branch: "plan/other-feature",
      prUrl: "https://github.com/example/repo/pull/43",
      outcome: "pr_opened",
    },
    linkedRun: {
      provider: selectedRun.provider,
      repoRoot: selectedRun.repoRoot,
      slug: selectedRun.slug,
    },
  });
  const html = renderToStaticMarkup(createElement(PipelineRuns, {
    runs: [run(), selectedRun],
    commissions: [commission(), selectedCommission],
    selectedCommissionId: "commission-1",
    onSelectCommission: () => undefined,
    selected: {
      repoKey: pipelineRepoKey(selectedRun.provider, selectedRun.repoRoot),
      slug: selectedRun.slug,
    },
    onSelect: () => undefined,
    onOpenSettings: () => undefined,
  }));

  assert.match(html, /<h3 class="pipelines-run-title">other-feature<\/h3>/);
  assert.match(html, /<code>plan\/other-feature<\/code>/);
  assert.doesNotMatch(html, /<code>plan\/add-widgets<\/code>/);
});

test("linked feature identity must match provider, repository, and slug", () => {
  const implementation = run();
  const mismatches: Array<Pick<PipelineRun, "provider" | "repoRoot" | "slug">> = [
    {
      provider: "future-provider" as PipelineRun["provider"],
      repoRoot: implementation.repoRoot,
      slug: implementation.slug,
    },
    {
      provider: implementation.provider,
      repoRoot: "/repo/other",
      slug: implementation.slug,
    },
    {
      provider: implementation.provider,
      repoRoot: implementation.repoRoot,
      slug: "other-feature",
    },
  ];

  for (const linkedRun of mismatches) {
    const html = renderToStaticMarkup(createElement(PipelineRuns, {
      runs: [implementation],
      commissions: [commission({ linkedRun })],
      selectedCommissionId: null,
      onSelectCommission: () => undefined,
      selected: {
        repoKey: pipelineRepoKey(implementation.provider, implementation.repoRoot),
        slug: implementation.slug,
      },
      onSelect: () => undefined,
      onOpenSettings: () => undefined,
    }));

    assert.doesNotMatch(html, /aria-label="Engineer attempts"/);
    assert.doesNotMatch(html, /aria-label="Specification handoff"/);
  }
});

test("commission disclosures stay reachable but collapse after implementation begins", () => {
  const beforeHandoff = renderToStaticMarkup(createElement(PipelineRuns, {
    runs: [],
    commissions: [commission({ handoff: null, linkedRun: null })],
    selectedCommissionId: "commission-1",
    onSelectCommission: () => undefined,
    selected: null,
    onSelect: () => undefined,
    onOpenSettings: () => undefined,
  }));
  assert.match(beforeHandoff, /<details[^>]*open=""[^>]*aria-label="Engineer attempts"/);

  const afterHandoff = renderToStaticMarkup(createElement(PipelineRuns, {
    runs: [run()],
    commissions: [commission()],
    selectedCommissionId: "commission-1",
    onSelectCommission: () => undefined,
    selected: null,
    onSelect: () => undefined,
    onOpenSettings: () => undefined,
  }));
  assert.match(afterHandoff, /<details[^>]*aria-label="Engineer attempts"/);
  assert.doesNotMatch(afterHandoff, /<details[^>]*open=""[^>]*aria-label="Engineer attempts"/);
  assert.match(afterHandoff, /<button[^>]*>Open implementation run/);
});

test("a synthetic commission run retains unknown provider steps after the canonical sequence", () => {
  const projected = pipelineRunForCommission(commission({
    lifecycle: "authoring",
    handoff: null,
    linkedRun: null,
    currentStep: "future_review",
    steps: [
      { name: "architecture_review", state: "done" },
      { name: "future_review", state: "in_progress" },
      { name: "future_ship", state: "pending" },
    ],
  }));

  assert.equal(
    projected.steps.filter((step) => step.name === "architecture_review").length,
    1,
    "a recognized step is projected once",
  );
  assert.deepEqual(projected.steps.slice(-2), [
    { name: "future_review", state: "in_progress" },
    { name: "future_ship", state: "pending" },
  ]);
});

test("Engineer progress never borrows BUILD or SHIP work before implementation exists", () => {
  const projected = pipelineRunForCommission(commission({
    lifecycle: "authoring",
    handoff: null,
    linkedRun: null,
    currentStep: "plan",
    steps: ENGINEER_STEP_NAMES.map((name) => ({
      name,
      state: name === "plan" ? "in_progress" : "pending",
    })),
  }));
  const meter = pipelinePhaseMeter(projected);
  assert.equal(projected.steps.some((step) => ["build", "finish"].includes(step.name)), false);
  assert.equal(meter?.segments.find((segment) => segment.phase === "BUILD")?.total, 0);
  assert.equal(meter?.segments.find((segment) => segment.phase === "SHIP")?.total, 0);

  const blocked = commission({
    lifecycle: "created",
    handoff: null,
    linkedRun: null,
    readinessRequired: true,
    readiness: {
      status: "blocked",
      code: "authentication_required",
      summary: "GitHub authentication is required",
      checkedCapabilities: ["git", "gh"],
      retryable: true,
      remedy: "Authenticate GitHub",
      diagnostic: "gh auth status failed",
      fingerprint: "blocked-v1",
      permitted: false,
      checkedAt: "2026-09-04T12:00:00.000Z",
    },
  });
  assert.equal(pipelineCommissionLine(blocked), "GitHub authentication is required");
  assert.equal(pipelineRunForCommission(blocked).group, "halted");
});

test("feature progress keeps completed Engineer work beside gated and active implementation", () => {
  const handedOff = commission({
    lifecycle: "awaiting_spec_merge",
    handoff: {
      planSlug: "add-widgets",
      branch: "plan/add-widgets",
      prUrl: "https://github.com/example/repo/pull/1",
      outcome: "pr_opened",
    },
    steps: ENGINEER_STEP_NAMES.map((name) => ({
      name,
      state: name === "prd" ? "skipped" as const : "done" as const,
    })),
  });
  const gated = pipelineFeatureProgress(handedOff, null);
  assert.deepEqual(gated.segments.map((segment) => segment.kind), ["engineer", "implementation"]);
  assert.equal(gated.segments[0]?.finished, gated.segments[0]?.total);
  assert.equal(gated.segments[0]?.degraded, true);
  assert.equal(gated.segments[1]?.total, null);
  assert.match(gated.count, /Engineer 13\/13 · Implementation gated/);

  const implementation = run({
    steps: [
      { name: "worktree", state: "done" },
      { name: "build", state: "in_progress" },
      { name: "finish", state: "pending" },
    ],
    lastStep: "build",
  });
  const active = pipelineFeatureProgress(handedOff, implementation);
  assert.equal(active.segments.length, 2);
  assert.equal(active.segments[0]?.finished, 13);
  assert.deepEqual(active.segments[1], {
    kind: "implementation",
    label: "Implementation",
    tone: "running",
    finished: 1,
    total: 3,
    weight: 3,
    current: true,
    degraded: false,
    detail: "Implementation: 1 of 3 steps finished. BUILD · Build · step 2 of 3",
  });

  const html = renderToStaticMarkup(createElement(PipelineRuns, {
    runs: [implementation],
    commissions: [handedOff],
    selectedCommissionId: handedOff.id,
    onSelectCommission: () => undefined,
    selected: null,
    onSelect: () => undefined,
    onOpenSettings: () => undefined,
  }));
  assert.equal(html.match(/class="tpm-seg/g)?.length, 2);
  assert.match(html, /Engineer 13\/13 · Implementation 1\/3/);
});

test("legacy provider lifecycle is explicit and offers no Phase 4 recovery action", () => {
  const legacy = commission({
    lifecycle: "authoring",
    capabilities: undefined,
    integrationOwner: undefined,
    readinessRequired: undefined,
    readiness: undefined,
    failure: undefined,
    retention: undefined,
    retirement: undefined,
    successorCandidate: undefined,
  });
  const html = renderToStaticMarkup(createElement(PipelineRuns, {
    runs: [],
    commissions: [legacy],
    selectedCommissionId: legacy.id,
    onSelectCommission: () => undefined,
    selected: null,
    onSelect: () => undefined,
    onOpenSettings: () => undefined,
  }));
  assert.match(html, /Ownership legacy provider/);
  assert.match(html, /Legacy provider - no readiness gate advertised/);
  assert.doesNotMatch(html, />Retry Engineer</);
  assert.doesNotMatch(html, />Check again</);
});

test("a conclusively failed retry host exposes the reserved attempt resume action", () => {
  const predecessor = commission().attempts[0]!;
  const recovering = commission({
    lifecycle: "created",
    attempts: [
      { ...predecessor, state: "failed", terminalReason: "provider_failed" },
      {
        ...predecessor,
        attempt: 2,
        launchKey: "launch-2",
        engineerRunId: "engineer-2",
        previousEngineerRunId: predecessor.engineerRunId,
        state: "created",
        terminalReason: null,
      },
    ],
    activeAttempt: 2,
    failure: null,
    handoff: null,
    linkedRun: null,
    recovery: {
      kind: "retry",
      predecessorAttempt: 1,
      predecessorEngineerRunId: "engineer-1",
      predecessorProviderRevision: 3,
      attempt: 2,
      state: "host_launch_failed",
      candidateFingerprint: null,
      error: "the managed host could not start",
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_001,
    },
  });
  const html = renderToStaticMarkup(createElement(PipelineRuns, {
    runs: [],
    commissions: [recovering],
    selectedCommissionId: recovering.id,
    onSelectCommission: () => undefined,
    selected: null,
    onSelect: () => undefined,
    onOpenSettings: () => undefined,
  }));

  assert.match(html, />Resume Engineer</);
  assert.match(html, /Resume the reserved Engineer retry on a fresh host/);
  assert.doesNotMatch(html, />Retry Engineer</);
});

test("an unbound recovery attempt exposes no unusable settlement action", () => {
  const predecessor = commission().attempts[0]!;
  const unbound = commission({
    lifecycle: "created",
    activeAttempt: 2,
    handoff: null,
    linkedRun: null,
    attempts: [
      { ...predecessor, state: "failed", terminalReason: "provider_failed" },
      {
        ...predecessor,
        attempt: 2,
        launchKey: "launch-2",
        engineerRunId: null,
        previousEngineerRunId: predecessor.engineerRunId,
        providerRevision: 0,
        state: "created",
        terminalReason: null,
      },
    ],
    recovery: {
      kind: "retry",
      predecessorAttempt: 1,
      predecessorEngineerRunId: "engineer-1",
      predecessorProviderRevision: 3,
      attempt: 2,
      state: "provider_reservation_failed",
      candidateFingerprint: null,
      error: "the provider reservation failed",
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_001,
    },
  });
  const render = (value: PipelineCommission): string => renderToStaticMarkup(createElement(
    PipelineRuns,
    {
      runs: [],
      commissions: [value],
      selectedCommissionId: value.id,
      onSelectCommission: () => undefined,
      selected: null,
      onSelect: () => undefined,
      onOpenSettings: () => undefined,
    },
  ));

  assert.doesNotMatch(render(unbound), />Cancel Pipeline</);
  assert.doesNotMatch(render({
    ...unbound,
    failure: {
      error: "provider failed",
      class: "provider",
      code: "provider_failed",
      summary: "Provider failed",
      retryable: false,
      remedy: null,
      diagnostic: null,
    },
  }), />Abandon commission</);
});

test("only explicit current commission blockers synthesize a recoverable halt", () => {
  const refusal = "artifact stem does not match the reserved feature slug";
  const landRefused = commission({
    lifecycle: "authoring",
    handoff: null,
    linkedRun: null,
    currentStep: null,
    blocker: { kind: "land_refused", reason: refusal },
    error: refusal,
  });
  assert.deepEqual(pipelineCommissionBlocker(landRefused), landRefused.blocker);
  assert.equal(pipelineCommissionLine(landRefused), "Engineer land refused");
  assert.deepEqual(pipelineRunForCommission(landRefused).halt, {
    class: "unclassified",
    reason: refusal,
  });
  assert.equal(pipelineRunForCommission(landRefused).group, "halted");
  assert.equal(landRefused.lifecycle, "authoring", "presentation must not terminate the commission");

  const failed = commission({
    lifecycle: "authoring",
    handoff: null,
    linkedRun: null,
    currentStep: "architecture_review",
    steps: [{ name: "architecture_review", state: "failed" }],
    blocker: {
      kind: "step_failed",
      step: "architecture_review",
      reason: "provider credentials expired",
    },
    error: "provider credentials expired",
  });
  assert.equal(pipelineCommissionLine(failed), "Architecture Review failed");
  assert.equal(pipelineRunForCommission(failed).group, "halted");

  const retrying = commission({
    ...failed,
    currentStep: "architecture_review",
    steps: [{ name: "architecture_review", state: "in_progress" }],
    blocker: null,
    error: "provider access restored",
  });
  assert.equal(pipelineCommissionBlocker(retrying), null);
  assert.equal(pipelineCommissionLine(retrying), "Architecture Review");
  assert.equal(pipelineRunForCommission(retrying).group, "building");
  assert.equal(pipelineRunForCommission(retrying).halt, null);

  const genericError = commission({
    lifecycle: "authoring",
    handoff: null,
    linkedRun: null,
    currentStep: null,
    blocker: null,
    error: refusal,
  });
  assert.equal(pipelineCommissionLine(genericError), "Engineer authoring");
  assert.equal(pipelineRunForCommission(genericError).group, "eligible");
  assert.equal(pipelineRunForCommission(genericError).halt, null);
});

test("a stale failed-step blocker cannot outlive the failed current step", () => {
  const stale = commission({
    lifecycle: "authoring",
    handoff: null,
    linkedRun: null,
    currentStep: "plan",
    steps: [
      { name: "architecture_review", state: "failed" },
      { name: "plan", state: "in_progress" },
    ],
    blocker: {
      kind: "step_failed",
      step: "architecture_review",
      reason: "old failure",
    },
    error: "old failure",
  });
  assert.equal(pipelineCommissionBlocker(stale), null);
  assert.equal(pipelineCommissionLine(stale), "Plan");
  assert.equal(pipelineRunForCommission(stale).group, "building");
});

// ---- the rail ---------------------------------------------------------------------------

test("the rail groups runs under the repositories being read, urgent group first", () => {
  const sections = pipelineRail(
    [
      run({ slug: "b-building", group: "building" }),
      run({ slug: "a-halted", group: "halted", halt: { class: "needs-human", reason: "gate" } }),
      run({ slug: "c-done", group: "processed" }),
    ],
    [repo()],
  );
  assert.equal(sections.length, 1);
  assert.deepEqual(
    sections[0]!.groups.map((group) => group.group),
    ["halted", "building", "processed"],
    "halted leads: it is the only group waiting on a person",
  );
  assert.equal(sections[0]!.total, 3);
  assert.equal(sections[0]!.daemon, "running");
});

test("a consented repository with no runs keeps its heading", () => {
  // "Nothing here yet" and "we are not looking at this" are different answers, and the
  // heading with its daemon chip is the only thing that can tell them apart.
  const sections = pipelineRail([], [repo({ daemon: "stopped" })]);
  assert.equal(sections.length, 1);
  assert.deepEqual(sections[0]!.groups, []);
  assert.equal(sections[0]!.total, 0);
});

test("a run whose repository is missing from the status list is still drawn", () => {
  // Consent withdrawal drops the runs and the status in one request, so the two disagreeing
  // means a response is in flight. A run nobody can see is worse than a heading that
  // outlives its status by a tick.
  const sections = pipelineRail([run()], []);
  assert.equal(sections.length, 1);
  assert.equal(sections[0]!.total, 1);
  assert.equal(sections[0]!.daemon, "unknown");
});

test("runs sort by slug inside a group, not by time", () => {
  // A rail that re-ordered itself whenever a step finished would move the row somebody was
  // reaching for. The groups carry the urgency; within one, stability is the answer.
  const sections = pipelineRail(
    [
      run({ slug: "zebra", updatedAt: 3 }),
      run({ slug: "alpha", updatedAt: 1 }),
      run({ slug: "middle", updatedAt: 2 }),
    ],
    [repo()],
  );
  assert.deepEqual(
    sections[0]!.groups[0]!.runs.map((entry) => entry.slug),
    ["alpha", "middle", "zebra"],
  );
});

// ---- which run the bare tab opens on -----------------------------------------------------

test("the bare tab opens on the most urgent run on the FLEET, not in the first repository", () => {
  // The defect this exists for: the rail is grouped per repository, so flattening it in
  // order picks the first repository's merely-building run over a second repository's
  // halted one. Urgency does not stop at a repository boundary - halted is the only group
  // waiting on a person, wherever it is.
  const sections = pipelineRail(
    [
      run({ repoRoot: "/repo/first", slug: "just-building", group: "building" }),
      run({
        repoRoot: "/repo/second",
        slug: "needs-somebody",
        group: "halted",
        halt: { class: "needs-human", reason: "a gate refused" },
      }),
    ],
    [repo({ repoRoot: "/repo/first" }), repo({ repoRoot: "/repo/second" })],
  );
  assert.deepEqual(
    sections.map((section) => section.repoRoot),
    ["/repo/first", "/repo/second"],
    "the rail still lists repositories in the operator's own order",
  );
  assert.equal(pipelineLeadRun(sections)?.slug, "needs-somebody");
});

test("repository order breaks a tie inside one group, and slug order inside that", () => {
  const sections = pipelineRail(
    [
      run({ repoRoot: "/repo/second", slug: "aaa-first-alphabetically", group: "building" }),
      run({ repoRoot: "/repo/first", slug: "zzz-last-alphabetically", group: "building" }),
      run({ repoRoot: "/repo/first", slug: "mmm-middle", group: "building" }),
    ],
    [repo({ repoRoot: "/repo/first" }), repo({ repoRoot: "/repo/second" })],
  );
  // The earlier repository wins the tie, and inside it the slug order the rail already draws.
  assert.equal(pipelineLeadRun(sections)?.slug, "mmm-middle");
});

test("a fleet with nothing in flight leads with nothing rather than throwing", () => {
  assert.equal(pipelineLeadRun(pipelineRail([], [repo()])), null);
  assert.equal(pipelineLeadRun([]), null);
});

/**
 * The reading order has to be a PERMUTATION of the persisted vocabulary, never a subset.
 *
 * `pipelineRail` only emits a group that appears in `PIPELINE_GROUP_ORDER`, so a member left
 * out of it is not a mis-sorted rail - it is a run that is invisible, uncounted, and
 * unreachable. The derivation makes that a compile error, and this makes it a test failure
 * as well, because the next change here might be someone replacing the derivation with a
 * hand-written list again. The other test below walks `PIPELINE_GROUP_ORDER` itself, so it
 * cannot see an omission from it - this is the one that can.
 */
test("the reading order carries every run group the vocabulary defines", () => {
  assert.deepEqual(
    [...PIPELINE_GROUP_ORDER].sort(),
    [...PIPELINE_RUN_GROUPS].sort(),
    "a group in the vocabulary but not in the reading order vanishes from the rail entirely",
  );
  assert.equal(
    new Set(PIPELINE_GROUP_ORDER).size,
    PIPELINE_GROUP_ORDER.length,
    "a duplicated group would draw its runs twice",
  );
  // And the order itself is the reading order, not the vocabulary's append-only one.
  assert.equal(PIPELINE_GROUP_ORDER[0], "halted", "halted leads: it is what wants a person");
  assert.deepEqual(PIPELINE_GROUP_ORDER.slice(-2), ["parked", "processed"], "outcomes last");
});

test("every group can lead, in the order an operator should meet them", () => {
  // Walks the whole vocabulary so a group added later cannot quietly rank above `halted`.
  for (const [index, group] of PIPELINE_GROUP_ORDER.entries()) {
    const rest = PIPELINE_GROUP_ORDER.slice(index);
    const sections = pipelineRail(
      rest.map((each) => run({ slug: `run-${each}`, group: each })),
      [repo()],
    );
    assert.equal(
      pipelineLeadRun(sections)?.slug,
      `run-${group}`,
      `${group} should lead a fleet holding ${rest.join(", ")}`,
    );
  }
});

test("a rail row says what a run is doing, or why it stopped", () => {
  assert.equal(pipelineRunLine(run()), "Explore");
  assert.equal(
    pipelineRunLine(run({ halt: { class: "needs-human", reason: "two blocking defects" } })),
    "two blocking defects",
  );
  assert.equal(pipelineRunLine(run({ lastStep: null })), "no step recorded yet");
});

// ---- the live eyebrow -------------------------------------------------------------------

test("the eyebrow counts position over the run's OWN steps", () => {
  // Not over the frozen table's 22. The two differ whenever the engine's vocabulary has
  // moved, and the projection is what actually exists.
  assert.equal(pipelineEyebrow(run()), "DECIDE · Explore · step 3 of 3");
  assert.equal(pipelineEyebrow(run({ lastStep: null })), "Not started");
  assert.equal(
    pipelineEyebrow(
      run({ steps: [{ name: "vibe_check", state: "in_progress" }], lastStep: "vibe_check" }),
    ),
    "Unknown step · vibe_check · step 1 of 1",
    "a step this build cannot place is still a step the run is on",
  );
});

test("an out-of-band step does not count toward the sequence", () => {
  // It is dispatched in response to something rather than in sequence, so counting it would
  // report a run as further along a path it was never on.
  const withRemediate = run({
    steps: [
      { name: "worktree", state: "done" },
      { name: "remediate", state: "done" },
    ],
    lastStep: "worktree",
  });
  assert.equal(pipelineEyebrow(withRemediate), "SETUP · Worktree · step 1 of 1");
});

// ---- the strip --------------------------------------------------------------------------

test("the strip places known steps by phase and carries unknown ones after them", () => {
  const strip = pipelineStrip(
    "ai-conductor",
    [
      { name: "worktree", state: "done" },
      { name: "build", state: "in_progress" },
      { name: "vibe_check", state: "pending" },
      { name: "remediate", state: "failed" },
    ],
    [],
  );
  assert.deepEqual(
    strip.phases.map((card) => [card.phase, card.steps.map((step) => step.name)]),
    [
      ["SETUP", ["worktree"]],
      ["UNDERSTAND", []],
      ["DECIDE", []],
      ["BUILD", ["build"]],
      ["SHIP", []],
    ],
  );
  assert.deepEqual(strip.unknown.map((step) => step.name), ["vibe_check"]);
  assert.deepEqual(strip.outOfBand.map((step) => step.name), ["remediate"]);
  assert.equal(strip.unknown[0]!.unknown, true);
  assert.equal(strip.unknown[0]!.state, "pending", "in the state the engine reported");
});

test("a step's gate verdict rides its row, and a skip is not a pass", () => {
  const strip = pipelineStrip(
    "ai-conductor",
    [{ name: "complexity", state: "skipped" }],
    [verdict({ step: "complexity", satisfied: true, reason: "skipped: tier S", skipped: true })],
  );
  const row = strip.phases.find((card) => card.phase === "DECIDE")!.steps[0]!;
  assert.equal(row.verdict?.skipped, true);
  assert.equal(pipelineVerdictStatus(row.verdict!).label, "Gate skipped");
  assert.equal(pipelineVerdictStatus(row.verdict!).tone, "stopped");
  assert.equal(pipelineVerdictStatus(verdict()).label, "Gate passed");
  assert.equal(pipelineVerdictStatus(verdict({ satisfied: false })).tone, "failed");
});

test("the retained no-op keeps its slot in the strip", () => {
  // The engine's own state still has it, and a strip that hid it would not match the file.
  const strip = pipelineStrip("ai-conductor", [{ name: "wiring_check", state: "done" }], []);
  const row = strip.phases.find((card) => card.phase === "BUILD")!.steps[0]!;
  assert.equal(row.deprecated, true);
});

test("a phase card folds its steps, and says when a pass was not fully earned", () => {
  const of = (states: string[]) =>
    pipelineStrip(
      "ai-conductor",
      states.map((state, i) => ({
        name: PIPELINE_STEPS["ai-conductor"][i]!.name,
        state: state as PipelineRun["steps"][number]["state"],
      })),
      [],
    );
  const stepsOf = (states: string[]) => of(states).phases.flatMap((card) => card.steps);

  assert.equal(pipelinePhaseStatus(stepsOf(["failed", "in_progress"]))?.tone, "failed");
  assert.equal(pipelinePhaseStatus(stepsOf(["in_progress", "pending"]))?.tone, "running");
  assert.equal(pipelinePhaseStatus(stepsOf(["stale", "pending"]))?.label, "Re-running");
  assert.equal(pipelinePhaseStatus(stepsOf(["done", "done"]))?.label, "Done");
  assert.equal(pipelinePhaseStatus(stepsOf(["pending", "pending"]))?.label, "Pending");

  const partlySkipped = pipelinePhaseStatus(stepsOf(["done", "skipped"]));
  assert.equal(partlySkipped?.label, "Done, 1 skipped");
  assert.equal(partlySkipped?.degraded, true, "a reader comparing two runs needs that difference");
  assert.equal(pipelinePhaseStatus([]), null);
});

// ---- attempts ---------------------------------------------------------------------------

test("a run with no kickback has exactly one attempt, and nothing is drawn for it", () => {
  assert.deepEqual(pipelineAttempts([]), [{ index: 1, kickback: null, current: true }]);
});

test("each recorded kickback opens an attempt, in the order they were answered", () => {
  const attempts = pipelineAttempts([
    verdict({ step: "plan", kickbackFrom: "build_review", checkedAt: 200 }),
    verdict({ step: "prd", kickbackFrom: "manual_test", checkedAt: 100 }),
  ]);
  assert.deepEqual(
    attempts.map((attempt) => [attempt.index, attempt.kickback?.from ?? null, attempt.current]),
    [
      [1, null, false],
      [2, "manual_test", false],
      [3, "build_review", true],
    ],
  );
});

test("one refusal that re-opened several gates is one attempt, not several", () => {
  // The engine writes a file per invalidated gate for one decision, so counting files would
  // report a run as having gone round four times when it went round once.
  const attempts = pipelineAttempts([
    verdict({ step: "plan", kickbackFrom: "build_review", checkedAt: 500 }),
    verdict({ step: "stories", kickbackFrom: "build_review", checkedAt: 500 }),
    verdict({ step: "prd", kickbackFrom: "build_review", checkedAt: 500 }),
  ]);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1]!.kickback?.to, ["plan", "stories", "prd"]);
});

test("two refusals whose step and time run together stay two attempts", () => {
  // The merge key's own collision pair: `("build_review", 12)` and `("build_review1", 2)`
  // concatenate to one string. Merging them would report a run as having gone round once
  // when it went round twice, and step names come from an engine whose vocabulary this build
  // does not control.
  const attempts = pipelineAttempts([
    verdict({ step: "plan", kickbackFrom: "build_review", checkedAt: 12 }),
    verdict({ step: "prd", kickbackFrom: "build_review1", checkedAt: 2 }),
  ]);
  assert.equal(attempts.length, 3, "one for the first pass, and one per distinct refusal");
  assert.deepEqual(
    attempts.map((attempt) => attempt.kickback?.from ?? null),
    [null, "build_review1", "build_review"],
    "sorted by when each was answered, and neither swallowed the other",
  );
});

test("an undated kickback still opens an attempt, sorted last and stably", () => {
  const attempts = pipelineAttempts([
    verdict({ step: "plan", kickbackFrom: "no-clock", checkedAt: null }),
    verdict({ step: "prd", kickbackFrom: "build_review", checkedAt: 10 }),
  ]);
  assert.deepEqual(
    attempts.map((attempt) => attempt.kickback?.from ?? null),
    [null, "build_review", "no-clock"],
  );
});

// ---- the footer -------------------------------------------------------------------------

test("the kickback rule names the steps a refusal returns to", () => {
  const rule = pipelineKickbackRule("ai-conductor");
  for (const label of ["PRD", "Architecture Review", "Stories", "Plan"]) {
    assert.ok(rule.includes(label), `the footer should name ${label}`);
  }
});

// ---- what it renders --------------------------------------------------------------------

function markup(over: Partial<PipelineRun> = {}, gates: PipelineGateVerdict[] = []): string {
  return renderToStaticMarkup(
    createElement(PipelineRunView, {
      run: run(over),
      detail: {
        state: "ready",
        detail: {
          provider: "ai-conductor",
          repoRoot: "/repo/demo",
          slug: "add-widgets",
          gates,
          readAt: 1_700_000_000_000,
        },
      },
    }),
  );
}

test("the detail draws the workflow diagram's own strip, not a lookalike", () => {
  const html = markup();
  // The leaves from `pipeline-bits.tsx`, which is what makes this the same picture as the
  // workflow run monitor rather than a second stage-rendering dialect.
  assert.match(html, /class="wf-pipeline"/);
  assert.match(html, /class="wf-pipeline-strip"/);
  assert.match(html, /class="wf-pipeline-stage[ "]/);
  assert.match(html, /class="wf-pipeline-terminus is-session"/);
  assert.match(html, /class="wf-pipeline-terminus is-end"/);
  assert.match(html, /class="wf-pipeline-seam"/);
  // Both termini, the five phases, and the footer that states the kickback rule.
  for (const word of ["Spec", "SETUP", "UNDERSTAND", "DECIDE", "BUILD", "SHIP", "Pull request"]) {
    assert.ok(html.includes(word), `the strip should carry ${word}`);
  }
  assert.match(html, /class="wf-pipeline-repair"/);
  // And the wires say what they cross.
  assert.match(html, /class="wf-pipeline-gate">plan filed</);
  assert.match(html, /class="wf-pipeline-gate">spec approved</);
});

test("a skipped step is drawn dashed, like a disabled command", () => {
  const html = markup({ steps: [{ name: "complexity", state: "skipped" }] });
  assert.match(html, /class="wf-pipeline-reviewer is-persona is-disabled"/);
  assert.match(html, /wf-pipeline-disabled-mark/);
});

test("an unknown step is rendered rather than dropped", () => {
  const html = markup({ steps: [{ name: "vibe_check", state: "in_progress" }] });
  assert.match(html, /Unknown steps/);
  assert.match(html, /pipelines-unknown-mark/);
  assert.ok(html.includes("vibe_check"), "the engine's own name for it, verbatim");
});

/**
 * The wire into the pull request says "run finished". The Unknown steps card is where steps
 * this build cannot place are parked rather than a boundary the run crossed, so the wire into
 * IT says nothing - otherwise one handoff is claimed on two different wires, and the card
 * between them reads as a stage the run walked through.
 */
test("the run-finished wire is the one entering the pull request, and only that one", () => {
  const plain = markup();
  assert.equal(
    plain.split(`class="wf-pipeline-gate">run finished<`).length - 1,
    1,
    "one labelled wire into the pull request",
  );

  const withUnknown = markup({ steps: [{ name: "vibe_check", state: "in_progress" }] });
  assert.equal(
    withUnknown.split(`class="wf-pipeline-gate">run finished<`).length - 1,
    1,
    "still exactly one, drawn after the Unknown steps card rather than before it",
  );
  const unknownAt = withUnknown.indexOf("Unknown steps");
  assert.ok(
    withUnknown.indexOf(`class="wf-pipeline-gate">run finished<`) > unknownAt,
    "the labelled wire follows the unknown card, so the unlabelled one leads into it",
  );
});

test("a halted run leads with the halt, in words rather than in colour", () => {
  const html = markup({
    group: "halted",
    halt: { class: "needs-human", reason: "the review found two blocking defects" },
  });
  assert.match(html, /pipelines-run-halt/);
  assert.ok(html.includes("Needs a human"));
  assert.ok(html.includes("the review found two blocking defects"));
});

test("the gate verdicts section carries each answer, its reason and its kickback", () => {
  const html = markup({}, [
    verdict({ step: "plan", satisfied: false, reason: "the plan skips migrations" }),
    verdict({ step: "prd", kickbackFrom: "build_review" }),
  ]);
  assert.match(html, /aria-label="Gate verdicts"/);
  assert.match(html, /class="pipelines-verdict is-refused"/);
  assert.ok(html.includes("the plan skips migrations"));
  assert.ok(html.includes("Re-opened by Build Review"));
});

test("the header reserves its action slot without drawing a dead control", () => {
  // Phase 4 fills it with the engine's control verbs. Until then there is nothing in it: a
  // greyed-out button that cannot do anything is worse than no button.
  const html = markup();
  assert.match(html, /class="pipelines-run-head"/);
  assert.equal(/<button/.test(html), false, "no control on a read-only surface");
});

test("attempt cards appear only once a run has been round more than once", () => {
  assert.equal(/pipelines-attempts/.test(markup()), false);
  const kicked = markup({}, [verdict({ step: "plan", kickbackFrom: "build_review" })]);
  assert.match(kicked, /aria-label="Kickback attempts"/);
  assert.match(kicked, /class="pipelines-attempt is-current"/);
  assert.ok(kicked.includes("Build Review sent it back to Plan"));
});

/**
 * Two runs whose repository root and slug concatenate to the same string.
 *
 * `("/repo/foo", "1-fix")` and `("/repo/foo1", "-fix")` are the pair `pipelineRunKey` exists
 * for. The rail keys its rows and its "active" mark by run identity, so a collision here is
 * not cosmetic: one click would mark two rows active, and React would reconcile two rows
 * under one key. The rail has to draw both, separately, and `pipelineRunKeyOf` has to tell
 * them apart.
 */
test("two runs whose repo and slug run together are still two runs", () => {
  const first = run({ repoRoot: "/repo/foo", slug: "1-fix" });
  const second = run({ repoRoot: "/repo/foo1", slug: "-fix" });
  assert.notEqual(
    pipelineRunKeyOf(first),
    pipelineRunKeyOf(second),
    "the shared key helper is what keeps these apart; a plain join does not",
  );

  const sections = pipelineRail(
    [first, second],
    [repo({ repoRoot: "/repo/foo" }), repo({ repoRoot: "/repo/foo1" })],
  );
  assert.deepEqual(
    sections.map((section) => section.total),
    [1, 1],
    "one run under each repository, not two under one and none under the other",
  );
});

// ---- what the two hooks rest on: both reads are TOTAL ------------------------------------

/**
 * Neither Pipelines read may reject, because both callers rely on that in their own way.
 *
 * `usePipelineRepos` awaits its read with no catch, on the documented promise that a failed
 * one leaves the previous rail standing. `usePipelineRunDetail` fires a detached
 * `void ...then(...)`. If either read could reject, the first would leave the poll's promise
 * unhandled and the second would raise an unhandled rejection and strand the reader on
 * "Reading the engine's gates...". Both are safe only because `fetchJson` is total - so that
 * totality is the thing to pin, rather than adding a catch at each call site that would be
 * dead code today and would hide the change if it ever stopped being true.
 */
test("a dropped connection resolves both pipeline reads to null rather than rejecting", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
  try {
    assert.equal(await fetchPipelineRepos(), null, "the rail's read survives a dead socket");
    assert.equal(
      await fetchPipelineRunDetail("ai-conductor", "/repo/demo", "add-widgets"),
      null,
      "the detail's read survives a dead socket",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a 5xx from the daemon resolves to null too, rather than throwing on the body", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("<html>gateway</html>", {
      status: 502,
      headers: { "content-type": "text/html" },
    })) as typeof fetch;
  try {
    assert.equal(await fetchPipelineRepos(), null);
    assert.equal(await fetchPipelineRunDetail("ai-conductor", "/repo/demo", "add-widgets"), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---- the styling discipline this surface inherits ---------------------------------------

test("this surface's own chip container gives the chip a track of its own", () => {
  // The lesson `workflow-pipeline-label-width.test.ts` pins next door, applied here: a chip
  // is `flex: none` and carries a whole phrase, so on a shared flex line it takes its width
  // out of the label beside it - which is how a run once drew a step name one letter per
  // line. This surface's one chip-beside-a-label container has to be a grid.
  const css = readFileSync(
    fileURLToPath(new URL("../src/web/styles.css", import.meta.url)),
    "utf8",
  );
  const body = /\.pipelines-verdict-head\s*\{([^}]*)\}/.exec(css)?.[1];
  assert.ok(body, "the .pipelines-verdict-head rule is gone");
  assert.match(body, /display:\s*grid/);
  assert.match(body, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/);
});

/**
 * The strip's cards hang on a midline here rather than stretching to the tallest.
 *
 * This engine's phases are 1, 1, 9, 5 and 6 steps, so the shared `align-items: stretch` gave
 * SETUP a card nine rows tall holding one row of content. The override has to stay scoped to
 * `.pipelines-run`: unscoped, it would relayout the workflow run's strip, which is the one
 * thing this surface promises never to touch.
 */
test("the shared strip is re-aligned for this surface only, never globally", () => {
  const css = readFileSync(
    fileURLToPath(new URL("../src/web/styles.css", import.meta.url)),
    "utf8",
  );
  const scoped = /\.pipelines-run\s+\.wf-pipeline-strip\s*\{([^}]*)\}/.exec(css)?.[1];
  assert.ok(scoped, "the scoped strip alignment rule is gone");
  assert.match(scoped, /align-items:\s*center/);

  // And the shared rule it overrides still says what the workflow surface depends on.
  const shared = /\n\.wf-pipeline-strip\s*\{([^}]*)\}/.exec(css)?.[1];
  assert.ok(shared, "the shared .wf-pipeline-strip rule is gone");
  assert.match(
    shared,
    /align-items:\s*stretch/,
    "the workflow strip must keep stretching; only the pipelines surface opts out",
  );
});

test("Pipelines empty state, linked row, PR link, and action menus use decorative Lucide SVG icons", () => {
  const emptyHtml = renderToStaticMarkup(createElement(PipelineRuns, {
    runs: [],
    commissions: [],
    selectedCommissionId: null,
    onSelectCommission: () => undefined,
    selected: null,
    onSelect: () => undefined,
    onOpenSettings: () => undefined,
  }));
  assert.match(emptyHtml, /<span class="workflow-empty-mark" aria-hidden="true"><svg\b[^>]*aria-hidden="true"/);
  assert.match(emptyHtml, /No pipelines yet/);
  assert.match(emptyHtml, /Conductor settings\s*<svg\b[^>]*aria-hidden="true"/);

  const implementation = run({ prUrl: "https://github.com/acme-demo/workbench/pull/77" });
  const populatedHtml = renderToStaticMarkup(createElement(PipelineRuns, {
    runs: [implementation],
    commissions: [commission()],
    selectedCommissionId: null,
    onSelectCommission: () => undefined,
    selected: {
      repoKey: pipelineRepoKey(implementation.provider, implementation.repoRoot),
      slug: implementation.slug,
    },
    onSelect: () => undefined,
    onOpenSettings: () => undefined,
  }));
  assert.match(
    populatedHtml,
    /aria-label="Open implementation run add-widgets"[^>]*><svg\b[^>]*aria-hidden="true"/,
  );

  const prViewHtml = renderToStaticMarkup(createElement(PipelineRunView, {
    run: implementation,
    detail: { state: "loading" },
  }));
  assert.match(prViewHtml, /Pull request\s*<svg\b[^>]*aria-hidden="true"/);

  const actionsHtml = renderToStaticMarkup(createElement(PipelineActions, {
    run: run({ halt: { class: "needs-human", reason: "awaiting review" } }),
    actions: ["daemon-pause", "park", "grant"],
    consoles: ["daemon"],
  }));
  assert.match(
    actionsHtml,
    /Grant DECIDE re-entry<span class="launch-caret" aria-hidden="true"><svg\b[^>]*aria-hidden="true"/,
  );
  assert.match(
    actionsHtml,
    /Open daemon console<span class="launch-caret" aria-hidden="true"><svg\b[^>]*aria-hidden="true"/,
  );
});
