import { resolveLlmEffort, resolveLlmRunner, type LlmRunnerAvailability, type LlmRunnerId, type ResolvedLlmRunner } from "@shared/llm.ts";
import { resolveModelChoice } from "@shared/model-choice.ts";
import { guardProviderModel, providerModelDefault } from "@shared/model.ts";
import { workflowPersonaModelSpec } from "@shared/workflow.ts";
import type { ThinkingLevel } from "@shared/types.ts";
import type { EnsembleEvaluatorGuidance } from "@shared/ensemble.ts";
import type { ReviewExecution, ReviewExecutionPins } from "./types.ts";

/**
 * Which runner and model judge one evaluator call, resolved at attempt time.
 *
 * Ensemble reviews share the Workflow Persona override order and use ensemble job defaults.
 *
 *  1. An explicit runner/model override wins - either the caller's own pin, or, absent that, the
 *     snapshotted Persona's overrides. A runner-only pin deliberately keeps the provider's
 *     balanced fallback so workflow Persona model upgrades do not switch ensemble reviews.
 *  2. Otherwise the `ensemble-comparison` job provider and model, whose ladder is the
 *     daemon's config -> env -> shipped-default one.
 *
 * It takes the PINS rather than the evaluator policy, and that is what lets it serve a panel: a
 * comparative policy carries one runner/model pair and a panel carries one per judge, so a
 * resolver that read the policy would have had to know which arm of the union it was holding to
 * answer a question that is the same either way. Ownership of the ladder stays here.
 *
 * An unresolvable configured runner is reported through `unknownRunner`, never swallowed, so the
 * settings panel can render the fallback as a fallback and not as the operator's own choice.
 */
export interface ComparativeExecutionDeps {
  /** The app-wide resolved runner (config -> env -> default), read once per attempt. */
  appRunner: ResolvedLlmRunner;
  /** The env override for a Persona's model (MISSION_WORKFLOW_PERSONA_MODEL), or null. */
  personaEnvModel: string | null;
  codexModels?: readonly string[];
  /** The `ensemble-comparison` job model, resolved for whichever runner ends up chosen. */
  jobModel(runnerId: LlmRunnerId): string;
  jobRunner: ResolvedLlmRunner;
  jobEffort?: ThinkingLevel | null;
  /** The daemon's live runner gate. A pinned runner behind a flag that is off falls back. */
  available: LlmRunnerAvailability;
}

export function resolveEvaluatorExecution(
  guidance: EnsembleEvaluatorGuidance,
  pins: ReviewExecutionPins,
  deps: ComparativeExecutionDeps,
): ReviewExecution {
  const explicitRunner = pins.runner ?? (guidance.kind === "persona" ? guidance.runner : null);
  const explicitModel = pins.model ?? (guidance.kind === "persona" ? guidance.model : null);
  const pinned = explicitRunner !== null || explicitModel !== null;
  const runner = explicitRunner !== null
    ? resolveLlmRunner(explicitRunner, undefined, deps.available)
    : pinned ? deps.appRunner : deps.jobRunner;
  // A pinned model is checked against the provider that actually runs: a judge pinned to
  // Gemini whose provider fell back must not hand `gemini-2.5-pro` to Claude.
  const modelId = pinned
    ? guardProviderModel(
        runner.id,
        resolveModelChoice(
          { ...workflowPersonaModelSpec(runner.id), fallback: providerModelDefault(runner.id, "balanced", deps.codexModels) },
          explicitModel,
          deps.personaEnvModel,
        ).id,
        "balanced",
        deps.codexModels,
      ).id
    : deps.jobModel(runner.id);
  const personaEffort = guidance.kind === "persona" ? guidance.effort : undefined;
  const effort = resolveLlmEffort(runner.id, modelId, personaEffort ?? deps.jobEffort).level;
  return {
    runnerId: runner.id,
    modelId,
    unknownRunner: runner.unknown,
    ...(effort && { effort }),
  };
}
