import { envVar } from "@shared/harness-runtime.mjs";
import { LLM_JOB_SPECS, liveLlmJobIds, resolveLlmJobModels } from "@shared/llm-jobs.ts";
import type { LlmJobId } from "@shared/llm-jobs.ts";
import type { LlmConfig } from "@shared/protocol.ts";
import type { ResolvedLlmRunner } from "@shared/llm.ts";
import type { LlmStatus } from "@shared/types.ts";
import {
  claudeTransportChoice,
  codexTransportChoice,
  geminiTransportChoice,
  getLlmConfig,
  liveLlmRunnerAvailable,
  llmJobRunner,
  llmRunnerChoice,
} from "./config.ts";
import { allLlmRunners } from "./index.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { codexProviderModelIds, daemonProviderModelIds } from "../harness/model-catalog-service.ts";

// What the app's offline work will actually spawn as, assembled for the one route that
// reports it.
//
// Split from `config.ts` because of the LAST import below. `allLlmRunners()` reaches every
// provider adapter, and one of them freezes `MISSION_CLAUDE_BIN` at module load - so anything
// that merely wants to RESOLVE a preference (the Inspector's config, Foreman's, and through
// `settings-status.ts` the registry itself) would have loaded a spawner to do it. The route
// genuinely needs the adapters, because a provider's human-facing label lives on its
// implementation and the browser cannot import one. Nothing else does.

/** Every job at once, plus the runner, each provider's transport and the providers. */
export function llmStatus(cfg: LlmConfig = getLlmConfig()): LlmStatus {
  // A job behind a preview flag that is off is not reported at all (`voice-routing`).
  const jobs = liveLlmJobIds(featureEnabled);
  const envValues = Object.fromEntries(
    jobs.map((job) => [job, envVar(LLM_JOB_SPECS[job].envKey)]),
  ) as Partial<Record<LlmJobId, string | undefined>>;
  const codexModelIds = codexProviderModelIds();
  const providerModels = daemonProviderModelIds();
  return {
    runner: llmRunnerChoice(cfg),
    // Foreman reads this resolved value over HTTP. It cannot read app_config, and resolving
    // only from its own environment would let the daemon and worker disagree about a stored
    // choice until one of them restarted.
    claudeTransport: claudeTransportChoice(cfg),
    codexTransport: codexTransportChoice(cfg),
    geminiTransport: geminiTransportChoice(cfg),
    ...(codexModelIds && { codexModelIds }),
    ...(providerModels && { providerModelIds: providerModels }),
    // Each job against ITS provider, which is no longer one answer for all five.
    models: Object.fromEntries(Object.entries(
      resolveLlmJobModels(cfg.models, envValues, (job) => llmJobRunner(job, cfg).id, providerModels),
    ).filter(([job]) => jobs.includes(job as LlmJobId))),
    // Beside the models rather than folded into them: a row prints the provider and the
    // model as two controls, and the provider carries its own source and `unknown`.
    jobRunners: Object.fromEntries(
      jobs.map((job) => [job, llmJobRunner(job, cfg)]),
    ) as Partial<Record<LlmJobId, ResolvedLlmRunner>>,
    // Ids AND labels, because a label lives on the implementation and the browser cannot
    // import one - see `LlmStatus.runners`.
    // Every provider, a gated one included: a saved Gemini choice keeps its label while the
    // flag is off, and the browser filters by its live flags (`pickableLlmRunners`).
    runners: allLlmRunners().map((r) => ({ id: r.id, label: r.label, available: liveLlmRunnerAvailable(r.id) })),
  };
}
