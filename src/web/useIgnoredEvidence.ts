import { useEffect, useRef, useState } from "react";
import { IGNORED_EVIDENCE_PAGE_SIZE, type IgnoredEvidenceDueEntry, type IgnoredEvidenceSummary } from "@shared/worktree-automatic-cleanup.ts";
import { acknowledgeLegacyEvidenceDrain, fetchIgnoredEvidencePage } from "./lib/api.ts";

export interface IgnoredEvidence {
  items: IgnoredEvidenceDueEntry[];
  remaining: number;
  loading: boolean;
  loadFailed: boolean;
  /** Load the next page, or ask again for the one that failed. */
  loadMore: () => void;
  /** Every copy the approval would cover has been listed, so it can be given. */
  reviewed: boolean;
  /**
   * The copies waiting for approval are not the ones listed before: `refused` when an approval
   * was turned down for it, `drifted` when a refresh found out first.
   */
  notice: "refused" | "drifted" | null;
  /** Approve deleting exactly the listed legacy copies. A list that moved on is said in `notice`. */
  approve: () => Promise<{ ok: boolean; error?: string }>;
}

/** Everything after the summary's own first page, or null when a page could not be read. */
async function readOlder(from: number, count: number) {
  const items: IgnoredEvidenceDueEntry[] = [];
  while (true) {
    const page = await fetchIgnoredEvidencePage(from + items.length, Math.min(IGNORED_EVIDENCE_PAGE_SIZE, count - items.length));
    if (!page) return null;
    items.push(...page.items);
    if (page.items.length === 0 || items.length >= count || from + items.length >= page.total) {
      return { items, total: page.total, listingFingerprint: page.listingFingerprint };
    }
  }
}

/**
 * The due ignored-file copies, oldest first. The view carries the first page and `loadMore` adds
 * the rest a page at a time, as `useHeldCheckouts` does for the holding area.
 *
 * Approving is bound to what was read: when the legacy copies change, the list goes back to its
 * first page, so an approval never covers a copy that was not on screen.
 */
export function useIgnoredEvidence(summary: IgnoredEvidenceSummary, refresh: () => Promise<void>): IgnoredEvidence {
  const [older, setOlder] = useState<IgnoredEvidenceDueEntry[]>([]);
  const [wanted, setWanted] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<IgnoredEvidence["notice"]>(null);
  const [listed, setListed] = useState(summary.listingFingerprint);
  const collapse = () => {
    setWanted(0);
    setOlder([]);
    setLoadFailed(false);
  };
  if (listed !== summary.listingFingerprint) {
    setListed(summary.listingFingerprint);
    collapse();
    if (listed !== null && summary.legacyPendingApproval) setNotice((current) => current ?? "drifted");
  }

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  /** The newer list a refresh was already asked for, so a view that stays behind cannot loop. */
  const askedFor = useRef<string | null>(null);
  useEffect(() => {
    if (wanted === 0) {
      setLoading(false);
      return;
    }
    let current = true;
    setLoading(true);
    void readOlder(summary.dueEntries.length, wanted).then((page) => {
      if (!current) return;
      setLoading(false);
      if (page && page.listingFingerprint === summary.listingFingerprint && page.total === summary.dueCount) {
        askedFor.current = null;
        setLoadFailed(false);
        setOlder(page.items);
        return;
      }
      const list = page && `${page.listingFingerprint}:${page.total}`;
      if (list === null || askedFor.current === list) {
        setLoadFailed(true);
        return;
      }
      // These pages belong to a newer list than the summary: read that before showing any of it.
      askedFor.current = list;
      void refreshRef.current();
    });
    return () => { current = false; };
  }, [summary, wanted, attempt]);

  const shownIds = new Set(summary.dueEntries.map((item) => item.id));
  const items = [...summary.dueEntries, ...older.filter((item) => !shownIds.has(item.id))];
  const reviewed = items.filter((item) => item.legacy).length >= summary.legacyDueCount;
  return {
    items,
    remaining: Math.max(0, summary.dueCount - items.length),
    loading,
    loadFailed,
    loadMore: () => (loadFailed ? setAttempt((count) => count + 1) : setWanted((count) => count + IGNORED_EVIDENCE_PAGE_SIZE)),
    reviewed,
    notice: notice === "drifted" && !summary.legacyPendingApproval ? null : notice,
    approve: async () => {
      if (!summary.listingFingerprint || !reviewed) return { ok: false, error: "Show every copy before approving." };
      const result = await acknowledgeLegacyEvidenceDrain(summary.listingFingerprint);
      if (result.ok) {
        setNotice(null);
      } else if (result.status === 409) {
        // Said beside the list it is about, not as a failure of the request.
        collapse();
        setNotice("refused");
        return { ok: true };
      }
      return result;
    },
  };
}
