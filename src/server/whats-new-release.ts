import { isNewerVersion, parseReleaseVersion } from "@shared/update.ts";
import type { WhatsNewCard } from "@shared/whats-new.ts";
import { WHATS_NEW_CARDS } from "./whats-new-registry.ts";
import { SERVICE_VERSION } from "./version.ts";

export function releasedCards(cards: readonly WhatsNewCard[], installed: string): WhatsNewCard[] {
  if (!parseReleaseVersion(installed)) return [];
  return cards.filter(card => parseReleaseVersion(card.introducedIn) && !isNewerVersion(installed, card.introducedIn));
}

// The running binary's version is fixed. Only flags and dismissals change between snapshots.
export const RELEASED_CARDS = releasedCards(WHATS_NEW_CARDS, SERVICE_VERSION);
