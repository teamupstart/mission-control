import { parseContextWindowSize } from "@shared/model.ts";
import { envVar } from "../config.ts";
import { readStandards } from "../standards.ts";
import { providerJsonSchema } from "../llm/json-schema.ts";
import { parseModelReply, runStructured } from "../llm/structured.ts";
import { readBrief } from "./brief.ts";
import type { ReviewPromptInput } from "./prompt.ts";
import { InspectorVerdictSchema } from "./verdict.ts";

/**
 * The default diff cap for a model with a 200k-token window. About 100k tokens of code, so
 * the diff alone takes half the window before the review reads a single file.
 */
export const DEFAULT_DIFF_BYTES = 400_000;
/**
 * The default diff cap for a model with a 1M-token window. About 250k tokens of code, a
 * quarter of the window, which leaves the review the same room to read files that the
 * 200k default never had. Not higher: the review's wall-clock ceiling (`TIMEOUT_MS`) is the
 * next limit a bigger diff reaches, and a timed-out review produces nothing.
 */
export const LONG_CONTEXT_DIFF_BYTES = 1_000_000;

/**
 * Cap on the diff we put in a prompt. A 2MB refactor is not reviewable in one pass anyway.
 *
 * The default follows the Inspector model's context window, so pass the model the review
 * will run on. Resolve it per review, never at module load: the model is editable at
 * runtime in Settings > Models. With no model, or one whose window is unknown, it is the
 * 200k-window default.
 *
 * BYTES, and `fetchDiff` applies it as such - it read as UTF-16 code units, which let a
 * diff of CJK or box-drawing content through at ~3x this.
 *
 * `INSPECTOR_MAX_DIFF_BYTES` is the documented override and is read BARE, with the
 * `MISSION_` / `FLEET_` / `HARNESS_` spellings `envVar` resolves still winning ahead of
 * it so no existing setting stops working. The bare alias is granted HERE, on this one
 * setting, and deliberately NOT added to `envVar`'s chain: that chain also serves
 * `envVar("HOME")` and `envVar("PORT")`, so a bare tier in it would let the `HOME` every
 * shell exports relocate the state directory and a stray `PORT` move the daemon off
 * 7317. This name is specific enough to carry no such collision.
 */
export function resolveMaxDiffBytes(model?: string | null): number {
  const override = envVar("INSPECTOR_MAX_DIFF_BYTES") ?? process.env.INSPECTOR_MAX_DIFF_BYTES;
  if (override !== undefined) return Number(override);
  return parseContextWindowSize(model).longContext ? LONG_CONTEXT_DIFF_BYTES : DEFAULT_DIFF_BYTES;
}
export const INSPECTOR_VERDICT_JSON_SCHEMA = providerJsonSchema(InspectorVerdictSchema);

export function prepareInspectorReview(
  input: Omit<ReviewPromptInput, "brief" | "standards"> & { repoRoot: string | null },
) {
  return {
    ...input,
    brief: readBrief(input.repoRoot),
    standards: readStandards(input.repoRoot, input.changedPaths),
  };
}

export function runInspectorReview(
  prompt: string, run: (prompt: string) => Promise<string>, maxAttempts: 1 | 2 = 2,
) {
  return runStructured<typeof InspectorVerdictSchema>(
    run, prompt, raw => parseModelReply(raw, InspectorVerdictSchema), "The inspector",
    undefined, { deferOnDrain: true, maxAttempts },
  );
}
