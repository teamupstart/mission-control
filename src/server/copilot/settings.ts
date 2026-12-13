import { computeLevel, LEVELS } from "@shared/achievements.ts";
import { copilotSettings } from "@shared/copilot.ts";
import { ACHIEVEMENTS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { copilotSettingsOverride } from "@shared/resident-overrides.ts";
import { residentLoops } from "@shared/residents.ts";
import { listUnlocks, ladderValues } from "../achievements/store.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getAvailableResidentProfile, readResidentProfileOverrides } from "../residents/store.ts";
import { builtinResidentProfileId } from "../residents/builtin-residents.ts";
import { getUiConfig } from "../ui-config.ts";
import type { CopilotMemorySettings } from "./memory.ts";

const PROFILE_ID = builtinResidentProfileId("copilot");

/**
 * Copilot's settings as they stand now: its own override keys (tips, wake time, teaching level),
 * its profile's loop for the daily wake's on/off, and the achievements level the teaching level
 * derives from. Read live, at every decision, so a change applies without a restart.
 */
export function readCopilotMemorySettings(profileId = PROFILE_ID): CopilotMemorySettings {
  const overrides = readResidentProfileOverrides(profileId)?.overrides;
  const profile = getAvailableResidentProfile(profileId);
  return {
    settings: copilotSettings(copilotSettingsOverride(overrides)),
    loopEnabled: profile ? residentLoops(profile.settings.loop) : true,
    achievementsLevel: copilotProgress()?.level ?? null,
  };
}

/**
 * The person's progress as Copilot may see it (R4.1, the one exception to achievements being
 * invisible to agents): the level, each unlock with its time and each ladder value. Never the
 * undelivered celebration batches, the tour window or the Away digest. Null while the
 * `achievements` preview is off or the person switched achievements off in Settings.
 */
export interface CopilotProgress {
  level: number;
  levelName: string;
  unlocks: { key: string; unlockedAt: number }[];
  ladders: Record<string, number>;
}

export function copilotProgress(): CopilotProgress | null {
  if (!featureEnabled(ACHIEVEMENTS_FLAG_ID) || !getUiConfig(false).achievementsEnabled) return null;
  const unlocks = listUnlocks();
  const level = computeLevel(unlocks.map((unlock) => unlock.key));
  return {
    level,
    levelName: LEVELS.find((candidate) => candidate.level === level)?.name ?? `Level ${level}`,
    unlocks: unlocks.map((unlock) => ({ key: unlock.key, unlockedAt: unlock.unlockedAt })),
    ladders: ladderValues(),
  };
}
