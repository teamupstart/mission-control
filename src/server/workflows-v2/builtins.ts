import {
  BUG_FIX_REVIEW_WORKFLOW_SLUG, DOCUMENTATION_REVIEW_WORKFLOW_SLUG, GENERAL_REVIEW_WORKFLOW_SLUG,
  LOCAL_PLAN_VALIDATION_WORKFLOW_SLUG, NO_MISTAKES_REVIEW_WORKFLOW_SLUG, PLAN_VALIDATION_WORKFLOW_SLUG,
} from "@shared/builtin-workflow.ts";
import type { Stage, StageMember } from "@shared/workflow-stages.ts";
import {
  action, builtinWorkflow, check, CODE_REVIEW_ROUND_LIMITS, PLAN_AND_DOCS_ROUND_LIMITS, PULL_REQUEST_SESSION_ACTION_ID,
  reviewer, type BuiltinWorkflow, type BuiltinWorkflowSource,
} from "./library.ts";

// The six workflows that ship with Mission Control, for V2: the same names, stages and judge groups
// as V1's newest versions, without the final gate. Local Inspector is a step, and V2 has no gate.
//
// `test/workflow-v2-builtins.test.ts` compares each with V1's and holds the few differences, each
// with its reason. It also holds the bytes of every version: bindings and runs name a version, so a
// change is a new one at the end of the list, and one that is here stays as it is. When a Persona's
// text changes, the versions before it keep their words through `personaExecution.snapshotOverrides`.
// The ids of nodes are in durable rows, so they never change either.

const review = (joinId: string | null, ...members: StageMember[]): Stage => ({ kind: "evaluation", joinId, members });
const pullRequest = (nodeId: string): Stage => action(nodeId, PULL_REQUEST_SESSION_ACTION_ID);
/** V1's documentation judges look again after every repair, whatever they said before. */
const everyRound = (nodeId: string, slug: string): StageMember => ({ ...reviewer(nodeId, slug), recheckAfterRepair: true });

interface Shipped {
  slug: string;
  name: string;
  description: string;
  limits: NonNullable<BuiltinWorkflowSource["bindingDefaults"]>;
  /** The short word in front of its nodes' ids. */
  prefix: string;
  /** Oldest first. */
  versions: readonly Stage[][];
}

const ship = ({ slug, name, description, limits, prefix, versions }: Shipped): BuiltinWorkflow => builtinWorkflow({
  slug, name, description, engine: "v2", bindingDefaults: limits,
  versions: versions.map((stages, index) => ({
    pipeline: { sessionId: `${prefix}-session`, endId: `${prefix}-end`, endOutcome: "Complete", stages },
    personaExecution: null,
    // V2 reads none of these three. A definition has to say something, so it says that there are none.
    completionPolicy: { kind: "none" }, resumptionPolicy: "auto", evidenceReadinessPolicy: "off",
    bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", ...limits },
    sourceDraftRevision: index + 1,
  })),
});

export const BUILTIN_WORKFLOWS_V2: readonly BuiltinWorkflow[] = [
  ship({
    slug: NO_MISTAKES_REVIEW_WORKFLOW_SLUG,
    name: "No-Mistakes Review (High Rigor)",
    description: "Typecheck, test, lint, and CodeRabbit when its YAML turns it on. Then eight judges: Intent Conformance and Test Coverage; "
      + "Code Risk, Quality and Design; Test Evidence, Documentation and Slop Filter. Then Local Inspector when local review is on, and a pull request.",
    limits: CODE_REVIEW_ROUND_LIMITS,
    prefix: "nmr2",
    versions: [[
      review("nmr2-checks", check("nmr2-typecheck", "typecheck"), check("nmr2-test", "test"), check("nmr2-lint", "lint")),
      review(null, check("nmr2-coderabbit", "coderabbit")),
      review("nmr2-intent-coverage", reviewer("nmr2-intent", "intent-conformance-judge"), reviewer("nmr2-coverage", "test-coverage-judge")),
      review("nmr2-depth", reviewer("nmr2-risk", "code-risk-reviewer"), reviewer("nmr2-quality", "code-quality-judge"), reviewer("nmr2-design", "code-design-reviewer")),
      review("nmr2-proof", reviewer("nmr2-evidence", "test-evidence-auditor"), reviewer("nmr2-documentation", "documentation-steward"), reviewer("nmr2-slop", "slop-filter")),
      review(null, check("nmr2-local-inspector", "inspector")),
      pullRequest("nmr2-pull-request"),
    ]],
  }),
  ship({
    slug: GENERAL_REVIEW_WORKFLOW_SLUG,
    name: "General Review",
    description: "Typecheck, test and lint, then judges for ordinary changes: Intent; Risk, Quality and Coverage; Evidence and Slop Filter. Then a pull request.",
    limits: CODE_REVIEW_ROUND_LIMITS,
    prefix: "gr2",
    versions: [[
      review("gr2-checks", check("gr2-typecheck", "typecheck"), check("gr2-test", "test"), check("gr2-lint", "lint")),
      review(null, reviewer("gr2-intent", "intent-conformance-judge")),
      review("gr2-depth", reviewer("gr2-risk", "code-risk-reviewer"), reviewer("gr2-quality", "code-quality-judge"), reviewer("gr2-coverage", "test-coverage-judge")),
      review("gr2-proof", reviewer("gr2-evidence", "test-evidence-auditor"), reviewer("gr2-slop", "slop-filter")),
      pullRequest("gr2-pull-request"),
    ]],
  }),
  ship({
    slug: BUG_FIX_REVIEW_WORKFLOW_SLUG,
    name: "Bug Fix Review",
    description: "Typecheck, test and lint, then judges for a bug fix: Intent; Root Cause & Regression, Risk and Coverage; Evidence and Slop Filter. Then a pull request.",
    limits: CODE_REVIEW_ROUND_LIMITS,
    prefix: "bfr2",
    versions: [[
      review("bfr2-checks", check("bfr2-typecheck", "typecheck"), check("bfr2-test", "test"), check("bfr2-lint", "lint")),
      review(null, reviewer("bfr2-intent", "intent-conformance-judge")),
      review("bfr2-depth", reviewer("bfr2-root-cause", "root-cause-regression-judge"), reviewer("bfr2-risk", "code-risk-reviewer"), reviewer("bfr2-coverage", "test-coverage-judge")),
      review("bfr2-proof", reviewer("bfr2-evidence", "test-evidence-auditor"), reviewer("bfr2-slop", "slop-filter")),
      pullRequest("bfr2-pull-request"),
    ]],
  }),
  ship({
    slug: PLAN_VALIDATION_WORKFLOW_SLUG,
    name: "Plan Validation",
    description: "Reviews a plan's intent, then its consistency across files, the order of its phases, and whether it can be built. Then a pull request. It runs no code checks.",
    limits: PLAN_AND_DOCS_ROUND_LIMITS,
    prefix: "pv2",
    versions: [[
      review(null, reviewer("pv2-intent", "intent-conformance-judge")),
      review("pv2-depth", reviewer("pv2-consistency", "plan-consistency-judge"), reviewer("pv2-dependencies", "phase-dependencies-judge"), reviewer("pv2-feasibility", "plan-feasibility-judge")),
      pullRequest("pv2-pull-request"),
    ]],
  }),
  ship({
    slug: LOCAL_PLAN_VALIDATION_WORKFLOW_SLUG,
    name: "Local Plan Validation",
    description: "Reviews the approved revision of a plan that is kept on this machine, and ends without a pull request. The code still goes through the workflow of its own task.",
    limits: PLAN_AND_DOCS_ROUND_LIMITS,
    prefix: "lpv2",
    versions: [[
      review(null, reviewer("lpv2-intent", "intent-conformance-judge")),
      review("lpv2-depth", reviewer("lpv2-consistency", "plan-consistency-judge"), reviewer("lpv2-dependencies", "phase-dependencies-judge"), reviewer("lpv2-feasibility", "plan-feasibility-judge")),
    ]],
  }),
  ship({
    slug: DOCUMENTATION_REVIEW_WORKFLOW_SLUG,
    name: "Documentation Review",
    description: "Checks the documentation, then reviews intent, accuracy, consistency and concise references. Every judge looks again after each repair. Then a pull request.",
    limits: PLAN_AND_DOCS_ROUND_LIMITS,
    prefix: "dr2",
    versions: [[
      review(null, check("dr2-documentation", "documentation")),
      review(null, everyRound("dr2-intent", "intent-conformance-judge")),
      review("dr2-depth", everyRound("dr2-steward", "documentation-steward"), everyRound("dr2-consistency", "documentation-consistency-judge"), everyRound("dr2-conciseness", "conciseness-reference-judge")),
      pullRequest("dr2-pull-request"),
    ]],
  }),
];
