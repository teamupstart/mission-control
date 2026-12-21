import { z } from "zod";
import type { CardIllustration } from "./card-illustration.ts";
import { resolveFeatureFlag, type FeatureFlagId, type FeatureFlagsConfig } from "./feature-flags.ts";
import { isSettingsCategory, settingsCategoryAvailable, type SettingsCategoryId } from "./settings-registry.ts";

export interface WhatsNewCard {
  id: string;
  introducedIn: string;
  featureFlag?: FeatureFlagId;
  title: string;
  body: string;
  illustration?: CardIllustration;
  action?: { label: string; target: `settings/${SettingsCategoryId}` };
}

export interface WhatsNewAcknowledgment {
  /** The registered shortcut destination at acknowledgment time, or null for dismissal only. */
  availableCategory: SettingsCategoryId | null;
}

export const WhatsNewAckAllSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(100),
});

export interface WhatsNewBulkAcknowledgment {
  acknowledgedIds: string[];
}

export function cardEnabled(card: WhatsNewCard, flags: FeatureFlagsConfig): boolean {
  return !card.featureFlag || resolveFeatureFlag(card.featureFlag, flags);
}

export function availableCardCategory(card: WhatsNewCard, flags: FeatureFlagsConfig): SettingsCategoryId | null {
  if (!cardEnabled(card, flags)) return null;
  const target = card.action?.target.slice("settings/".length);
  return target && isSettingsCategory(target) && settingsCategoryAvailable(target, flags) ? target : null;
}
