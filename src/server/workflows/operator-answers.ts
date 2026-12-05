import { createHash } from "node:crypto";
import { canonicalJson } from "@shared/shaping.ts";
import type { WorkflowOperatorAnswer } from "@shared/workflow.ts";

/** Hash complete records in evaluator order, independent of object key order across HTTP. */
export function operatorAnswersDigest(answers: readonly WorkflowOperatorAnswer[] = []): string {
  return createHash("sha256").update(canonicalJson(answers)).digest("hex");
}
