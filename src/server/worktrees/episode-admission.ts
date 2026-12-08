import type { TaskRepoRef } from "@shared/task-repos.ts";
import { ordinaryProbeKey, providerAdmitted } from "./write-exclusion.ts";

/**
 * Admission of a checkout-owning managed episode: its provider must hold a passing write-exclusion
 * probe for its current configuration (see `write-exclusion.ts`). Ordinary storage has none, so
 * production enrollment of checkout-owning episodes stays closed.
 */
export function supportsGuardedEpisodeReturn(checkout: TaskRepoRef): boolean {
  return !!checkout.provider && providerAdmitted(ordinaryProbeKey(checkout.provider));
}
