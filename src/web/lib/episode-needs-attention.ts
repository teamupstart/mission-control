import type { ManagedEpisodeView } from "@shared/types.ts";

export function episodeAwaitingSettlement(episode: ManagedEpisodeView): boolean {
  const recovery = episode.recovery ?? [];
  return episode.state === "recoverable" || episode.state === "ending" || episode.receiptPending ||
    // Owned checkouts without a recovery view are still reserved.
    episode.checkouts.some(path => !recovery.some(view => view.path === path)) ||
    recovery.some(view => view.returnState !== "returned");
}

export function episodeNeedsAttention(episode: ManagedEpisodeView): boolean {
  return episodeAwaitingSettlement(episode) || !!episode.recovery?.some(view =>
    view.state === "saved" && (view.expiresInMs ?? 0) > 0 && !view.restores.some(r => r.state === "completed"));
}
