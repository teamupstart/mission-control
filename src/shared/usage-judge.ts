// Which judge a charge paid for, as exported telemetry names it. Every value comes from a fixed
// list, so an operator's own judge never leaves the machine by name or id.

import { costPart } from "./cost-parts.ts";
import type { LlmSpendRole } from "./llm-spend.ts";

/** The built-in Personas, by library id. `test/builtin-personas.test.ts` holds this to `personas/`. */
export const BUILTIN_JUDGE_IDS = [
  "builtin:code-design-reviewer",
  "builtin:code-quality-judge",
  "builtin:code-risk-reviewer",
  "builtin:conciseness-reference-judge",
  "builtin:copilot",
  "builtin:documentation-consistency-judge",
  "builtin:documentation-steward",
  "builtin:intent-conformance-judge",
  "builtin:phase-dependencies-judge",
  "builtin:plan-consistency-judge",
  "builtin:plan-feasibility-judge",
  "builtin:root-cause-regression-judge",
  "builtin:sidekick",
  "builtin:slop-filter",
  "builtin:test-coverage-judge",
  "builtin:test-evidence-auditor",
] as const;

/** `unknown` is a review whose judge nobody recorded, and `none` is a charge that was not a review. */
export const USAGE_JUDGES = [...BUILTIN_JUDGE_IDS, "github-inspector", "custom", "unknown", "none"] as const;
export type UsageJudge = (typeof USAGE_JUDGES)[number];

export function usageJudge(role: LlmSpendRole, judgeKey: string | undefined): UsageJudge {
  if (judgeKey) return BUILTIN_JUDGE_IDS.find((id) => id === judgeKey) ?? "custom";
  if (costPart(role, null) !== "reviews") return "none";
  return role.startsWith("inspector:") ? "github-inspector" : "unknown";
}
