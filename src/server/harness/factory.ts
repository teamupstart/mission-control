import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { harnessAvailable, harnessUnavailableWhy } from "@shared/harness-capabilities.ts";
import { THINKING_LEVELS, type AgentType } from "@shared/types.ts";
import { STATE_DIR } from "../config.ts";
import { factoryConnection } from "../factory-droid/startup.ts";
import { listFactoryModels } from "../factory-sdk.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { resolveBinSpec } from "./bin.ts";
import { factoryDispatchReleaseVerified } from "./factory-release.ts";
import type { ModelCatalogDiscover } from "./types.ts";

export const factoryBin = { env: "DROID_BIN", legacyEnv: [], command: "droid" } as const;

export function factoryDispatchEnabled(): boolean {
  return harnessAvailable("factory", featureEnabled, factoryDispatchReleaseVerified());
}

export function dispatchHarnessUnavailable(agent: AgentType, plainInteractive: boolean): string | null {
  return harnessUnavailableWhy(agent, featureEnabled, plainInteractive && factoryDispatchReleaseVerified());
}

export function connectFactoryDispatch() {
  return factoryConnection({ enabled: factoryDispatchEnabled(), stateDir: STATE_DIR, binary: resolveBinSpec(factoryBin) });
}

export const discoverFactoryModels: ModelCatalogDiscover = async (signal) => {
  const connection = await connectFactoryDispatch().catch(() => null);
  if (!connection || signal.aborted) return { ok: false, problem: "unavailable" };
  const home = await mkdtemp(join(STATE_DIR, "factory-catalog-"));
  try {
    const models = await listFactoryModels({ ...connection, home, cwd: home, signal });
    const choices = models.filter((model) => !model.disabled).map((model) => ({
      id: model.id,
      label: model.displayName,
      hint: null,
      provider: null,
      contextWindow: null,
      reasoning: null,
      inputModes: ["text"] as const,
      launchEfforts: THINKING_LEVELS.filter((level) => model.supportedReasoningEfforts?.includes(level)
        && !model.disabledReasoningEfforts?.includes(level)),
    }));
    return { ok: true, choices: choices.map((choice) => ({ ...choice, inputModes: [...choice.inputModes] })) };
  } catch {
    return { ok: false, problem: "rpc_failed" };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
};
