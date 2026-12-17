import { availableCardCategory, cardEnabled, type WhatsNewAcknowledgment, type WhatsNewCard } from "@shared/whats-new.ts";
import type { FeatureFlagsConfig } from "@shared/feature-flags.ts";
import { getUiConfig, setUiConfig } from "./ui-config.ts";
import { RELEASED_CARDS } from "./whats-new-release.ts";

/** Send only eligible copy, never the installation's other one-time UI history. */
export function whatsNewSnapshot(flags: FeatureFlagsConfig): { whatsNew?: WhatsNewCard[] } {
  const cards = RELEASED_CARDS.filter(card => cardEnabled(card, flags));
  if (!cards.length) return {};
  const seen = new Set(getUiConfig(false).whatsNewSeen);
  return { whatsNew: cards.filter(card => !seen.has(card.id)) };
}

export function acknowledgeCard(id: string, flags: FeatureFlagsConfig): WhatsNewAcknowledgment | null {
  // A disconnected window can still dismiss a released card after its flag turns off.
  const card = RELEASED_CARDS.find(card => card.id === id);
  if (!card) return null;
  if (!getUiConfig(false).whatsNewSeen?.includes(id)) setUiConfig({ whatsNewSeen: [id] });
  return { availableCategory: availableCardCategory(card, flags) };
}

/**
 * Acknowledge a batch of released cards atomically (used by "Dismiss all").
 * Only the explicitly supplied ids are marked seen, so hidden flagged cards stay eligible
 * when their flag is enabled later.
 */
export function acknowledgeCards(ids: readonly string[]): string[] | null {
  const unique = [...new Set(ids)];
  if (!unique.length) return null;
  const releasedIds = new Set(RELEASED_CARDS.map(card => card.id));
  if (unique.some(id => !releasedIds.has(id))) return null;
  const seen = new Set(getUiConfig(false).whatsNewSeen);
  const unseen = unique.filter(id => !seen.has(id));
  if (unseen.length) setUiConfig({ whatsNewSeen: unseen });
  return unique;
}
