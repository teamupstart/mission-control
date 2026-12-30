import { envVar } from "@shared/harness-runtime.mjs";
import { llmRunnerHonoured, resolveLlmRunner } from "@shared/llm.ts";
import type { LlmRunnerAvailability, LlmRunnerId, ResolvedLlmRunner } from "@shared/llm.ts";
import { resolveModelChoice } from "@shared/model-choice.ts";
import type { ResolvedModel } from "@shared/model-choice.ts";
import { guardProviderModel } from "@shared/model.ts";
import {
  WORKFLOW_PERSONA_MODEL_ENV,
  nodeExecutionOverride,
  resolvePersonaEffort,
  workflowPersonaModelSpec,
} from "@shared/workflow.ts";
import type {
  Persona,
  PersonaExecutionView,
  WorkflowNodeExecutionOverride,
} from "@shared/workflow.ts";
import { codexProviderModelIds } from "../harness/model-catalog-service.ts";
import { liveLlmRunnerAvailable, llmRunnerChoice } from "../llm/config.ts";

export function resolvePersonaModel(
  runner: LlmRunnerId,
  model: string | null | undefined,
  envModel: string | null | undefined,
): ResolvedModel {
  const spec = workflowPersonaModelSpec(runner, codexProviderModelIds());
  const resolved = resolveModelChoice(spec, model, envModel);
  // A saved pair outlives the provider it was saved for: a Gemini Persona whose provider
  // fell back to Claude still carries `gemini-2.5-pro`. Never hand another provider's model
  // to this one. The stored Persona is untouched, so the pair returns when the gate reopens.
  if (guardProviderModel(runner, resolved.id, "balanced").unsupported === null) return resolved;
  return { id: spec.fallback, source: "default" };
}

/**
 * Resolve the exact provider/model a fresh Persona call would use.
 *
 * Parameters are injectable so contract tests can exercise the ladder without reading app config
 * or process environment. Production callers omit them and get the live values per call.
 */
export function resolvePersonaExecution(
  // `effort` optional so a published snapshot written before effort existed resolves as-is.
  persona: Pick<Persona, "runner" | "model"> & { effort?: Persona["effort"] },
  appRunner: ResolvedLlmRunner = llmRunnerChoice(),
  envModel: string | null | undefined = envVar(WORKFLOW_PERSONA_MODEL_ENV),
): PersonaExecutionView {
  const runner =
    persona.runner === null
      ? appRunner
      : resolveLlmRunner(persona.runner as string, undefined, liveLlmRunnerAvailable);
  const model = resolvePersonaModel(runner.id, persona.model, envModel);
  return { runner, model, effort: resolvePersonaEffort(runner.id, model.id, persona.effort) };
}

/**
 * The provider and model ONE published Persona node runs under.
 *
 * A narrow composition over `resolvePersonaExecution` rather than a second ladder. Without an
 * override this delegates verbatim, so the app/environment fallback ranking keeps its single
 * owner and every non-workflow caller of that function is untouched. With one, the node's
 * explicit pair wins outright - over the Persona, over app config, and over the environment -
 * because that is the only reading of "this workflow chose this model" that survives someone
 * else editing the Persona afterwards.
 *
 * Both halves are reported as `config`, which is honest: they came from stored configuration
 * an operator wrote, exactly like a Persona's own override does. The distinction the UI draws
 * - Persona default versus workflow override - is a question about which OBJECT holds the
 * value, not about which layer of the fallback ladder won, and the version already answers it
 * by carrying the two separately.
 *
 * `resolvePersona` is injectable so the engine can keep passing its own test seam through.
 */
export function resolveWorkflowNodeExecution<P extends Pick<Persona, "runner" | "model">>(
  node: { persona: P; executionOverride?: WorkflowNodeExecutionOverride },
  resolvePersona: (persona: P) => PersonaExecutionView = resolvePersonaExecution,
  available: LlmRunnerAvailability = liveLlmRunnerAvailable,
): PersonaExecutionView {
  const override = nodeExecutionOverride(node);
  if (!override) return resolvePersona(node.persona);
  // An override pinned to a runner that may not run new work (a preview provider whose flag is
  // off) is kept in the published graph but not honoured: the node runs as its Persona would,
  // and says which id it dropped, exactly as the Persona, job and Foreman ladders do. Turning
  // the flag back on restores the override with no edit.
  if (!llmRunnerHonoured(override.runner, available)) {
    const inherited = resolvePersona(node.persona);
    return { ...inherited, runner: { ...inherited.runner, unknown: override.runner } };
  }
  return {
    runner: { id: override.runner, source: "config", unknown: null },
    model: { id: override.model, source: "config" },
    // The override replaces the Persona's whole choice, effort included: an override without
    // one runs at the provider default, never at a level the Persona picked for another model.
    effort: resolvePersonaEffort(override.runner, override.model, override.effort),
  };
}
