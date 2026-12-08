import { GEMINI_INTEGRATION_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { harnessAvailable } from "@shared/harness-capabilities.ts";
import { RESIDENT_AGENTS, type ResidentAgent } from "@shared/residents.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";

/**
 * The resident harnesses this dashboard offers now: every one in `RESIDENT_AGENTS` whose preview
 * flag, if it has one, is on. `keep` stays listed regardless, so a saved choice is never hidden.
 */
export function useOfferedResidentAgents(keep: readonly ResidentAgent[] = []): ResidentAgent[] {
  const geminiEnabled = useFeatureFlag(GEMINI_INTEGRATION_FLAG_ID);
  return RESIDENT_AGENTS.filter((agent) => harnessAvailable(agent, geminiEnabled) || keep.includes(agent));
}
