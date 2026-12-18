import type { AgentType } from "@shared/types.ts";
import { harnessUnavailableWhy } from "@shared/harness-capabilities.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { factoryDispatchReleaseVerified } from "./factory-release.ts";

export function dispatchHarnessUnavailable(agent: AgentType, plainInteractive: boolean): string | null {
  return harnessUnavailableWhy(agent, featureEnabled, plainInteractive && factoryDispatchReleaseVerified());
}
