import { LAUNCHER_AGENTS, agentLabel, launcherModels, resolveNamedModel } from "@shared/launcher-choices.ts";
import { GEMINI_INTEGRATION_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { harnessUnavailableWhy } from "@shared/harness-capabilities.ts";
import type { HomeDispatchAgentChoice } from "@shared/home-dispatch.ts";
import { modelLabel } from "@shared/model.ts";
import type { AgentType, TaskKind } from "@shared/types.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { resolveAgentBin } from "../harness/index.ts";
import { resolveDispatchModel, resolveTaskAgent } from "../harnesses.ts";
import { resolveBinPath } from "../util/exec.ts";

// The agents the launcher chip offers for a kind and the one rule that checks a draft's pick. The
// chip, Claude's `start_dispatch` tool and the draft routes share `@shared/launcher-choices.ts`;
// what only the daemon can say is which agents can run on this machine right now.

/**
 * The agents that can run a task of `kind` now: offered by the chip, enabled, and with a binary that
 * resolves. The kind's own agent leads, so the first choice is what an unpinned task would get.
 */
export async function runnableLauncherAgents(kind: TaskKind): Promise<HomeDispatchAgentChoice[]> {
  const kindAgent = resolveTaskAgent(kind);
  const runnable: AgentType[] = [];
  for (const agent of LAUNCHER_AGENTS) {
    if (harnessUnavailableWhy(agent, featureEnabled(GEMINI_INTEGRATION_FLAG_ID)) !== null) continue;
    if ((await resolveBinPath(resolveAgentBin(agent)).catch(() => null)) === null) continue;
    runnable.push(agent);
  }
  runnable.sort((a, b) => Number(b === kindAgent) - Number(a === kindAgent));
  return runnable.map((agent) => ({
    value: agent,
    label: agentLabel(agent),
    defaultModel: modelLabel(resolveDispatchModel(agent, null, null, kind)),
    models: launcherModels(agent),
  }));
}

/**
 * Checks a draft's agent and model when they are picked and returns the model as the draft should
 * hold it: the catalog id the resolver found, or `undefined` for Default (the agent's own choice).
 * A pick that cannot be filed comes back as a refusal listing the valid choices.
 */
export async function launchPick(kind: TaskKind, agent: AgentType | undefined, model: string | undefined): Promise<{ model: string | undefined } | { refusal: string }> {
  const effective = agent ?? resolveTaskAgent(kind);
  if (agent !== undefined) {
    const runnable = await runnableLauncherAgents(kind);
    if (!runnable.some((choice) => choice.value === agent)) {
      const choices = runnable.map((choice) => choice.label).join(", ");
      return { refusal: `${agentLabel(agent)} cannot run this task now${choices ? `. The choices are: ${choices}` : ""}` };
    }
  }
  if (model === undefined) return { model: undefined };
  const resolved = resolveNamedModel(model, effective);
  if ("refusal" in resolved) return { refusal: resolved.refusal.replace(/ Nothing was created\.$/u, "") };
  return { model: resolved.model ?? undefined };
}
