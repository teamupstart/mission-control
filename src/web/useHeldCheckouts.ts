import { useEffect, useState } from "react";
import { HELD_PAGE_SIZE, type AutomaticCleanupView, type HeldCheckoutView } from "@shared/worktree-automatic-cleanup.ts";
import { fetchHeldCheckouts } from "./lib/api.ts";

export interface HeldCheckouts {
  items: HeldCheckoutView[];
  remaining: number;
  loading: boolean;
  loadFailed: boolean;
  /** Load the next older page, or ask again for the one that failed. */
  loadMore: () => void;
}

/**
 * The holding area. The view carries the newest page; `loadMore` loads older entries a page at a
 * time, so every held entry stays reachable for Restore. The older entries stay loaded across a
 * refresh (a restore, a sweep), reloaded from the same point, so Restore never loses the place.
 */
export function useHeldCheckouts(view: AutomaticCleanupView): HeldCheckouts {
  const [older, setOlder] = useState<HeldCheckoutView[]>([]);
  const [wanted, setWanted] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (wanted === 0) {
      setOlder([]);
      return;
    }
    let current = true;
    setLoading(true);
    void fetchHeldCheckouts(view.held.length, wanted).then((page) => {
      if (!current) return;
      setLoading(false);
      setLoadFailed(page === null);
      if (page) setOlder(page.items);
    });
    return () => { current = false; };
  }, [view, wanted, attempt]);
  const shownIds = new Set(view.held.map((item) => item.id));
  const items = [...view.held, ...older.filter((item) => !shownIds.has(item.id))];
  return {
    items,
    remaining: Math.max(0, view.heldTotal.count - items.length),
    loading,
    loadFailed,
    loadMore: () => (loadFailed ? setAttempt((count) => count + 1) : setWanted((count) => count + HELD_PAGE_SIZE)),
  };
}
