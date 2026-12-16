import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { harnessAvailable } from "@shared/harness-capabilities.ts";
import type { FeatureFlagId } from "@shared/feature-flags.ts";
import { THINKING_LEVELS } from "@shared/types.ts";
import { stateDir } from "@shared/harness-runtime.mjs";
import { factoryConnection } from "../factory-droid/startup.ts";
import { listFactoryModels } from "../factory-sdk.ts";
import { resolveBinSpec } from "./bin.ts";
import { factoryDispatchReleaseVerified } from "./factory-release.ts";
import type { ModelCatalogDiscover } from "./types.ts";

export const factoryBin = { env: "DROID_BIN", legacyEnv: [], command: "droid" } as const;

// The catalog and harness registry are also reachable from the Foreman worker.
// Only the daemon installs a settings reader; importing the registry never pulls in SQLite.
let readFeatureFlag: (flag: FeatureFlagId) => boolean = () => false;

export function configureFactoryPreview(read: typeof readFeatureFlag): void {
  readFeatureFlag = read;
}

export function factoryDispatchEnabled(): boolean {
  return harnessAvailable("factory", readFeatureFlag, factoryDispatchReleaseVerified());
}

export function connectFactoryDispatch() {
  return factoryConnection({ enabled: factoryDispatchEnabled(), stateDir: stateDir(), binary: resolveBinSpec(factoryBin) });
}

export const discoverFactoryModels: ModelCatalogDiscover = async (signal) => {
  const connection = await connectFactoryDispatch().catch(() => null);
  if (!connection || signal.aborted) return { ok: false, problem: "unavailable" };
  const home = await mkdtemp(join(stateDir(), "factory-catalog-"));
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
