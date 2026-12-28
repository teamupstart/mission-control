import { RecordRecovery } from "./RecordRecovery.tsx";
import { createContext, useContext, useEffect, useState } from "react";
import { CLEANUP_CASE_CLEARED } from "@shared/protocol.ts";
import {
  CLEANUP_CARD_ITEM_ID, cleanupReasons, cleanupSnoozedUntil, ordinaryCleanupBlocker, cleanupCaseKey, WORKTREE_CLEANUP_ISSUE_LIMIT,
  type AttentionSnoozeTimes, type CleanupCase, type SnoozeCleanupRequest, type WorktreeCleanupAttentionState, type WorktreeCleanupIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { api } from "../lib/api.ts";
import { useCopyFeedback } from "../lib/clipboard.ts";
import { returnTime } from "../lib/review-snooze.ts";
import { Tooltip } from "./Tooltip.tsx";

export const CleanupContext = createContext<WorktreeCleanupAttentionState | null>(null);

/** The timed dismissals of worktree cleanup, and how to set one or end it early (null). */
export const CleanupSnoozesContext = createContext<{
  snoozes: AttentionSnoozeTimes | null;
  snoozeCleanup: (target: SnoozeCleanupRequest["target"], delay: SnoozeCleanupRequest["delay"]) => Promise<string | null>;
}>({ snoozes: null, snoozeCleanup: async () => "Worktree cleanup is not connected yet" });

export const presence = {
  "missing": "Checkout missing · No Git registration",
  "missing-registered": "Checkout missing · Git registration remains",
  "registered": "Registered checkout",
  "unregistered": "Present · Unregistered",
  "unknown": "Checkout or registration unverified",
} satisfies Record<CleanupCase["presence"], string>;

export function CleanupDetails({ issue }: { issue: WorktreeCleanupIssue }) {
  const copy = useCopyFeedback({ resetOn: issue.path });
  if (!issue.recovery) return null;
  return <div className="wt-case-details">
    <strong>{presence[issue.recovery.presence]}</strong>
    <span>{cleanupReasons[ordinaryCleanupBlocker(issue)]}</span>
    <span>{issue.repoRoot ?? "Repository unknown"}</span>
    <code>{issue.path || "Path unknown"}</code>
    <RecordRecovery issue={issue} />
    {!issue.recovery.previewKnown && <span className="dim">Couldn’t check files or commits</span>}
    {issue.path && <Tooltip label="Copy the checkout path to the clipboard">
      <button className="wt-inbox-inline-link" type="button" onClick={() => void copy.copy(issue.path)}>
        {copy.copied ? "Copied" : "Copy path"}
      </button>
    </Tooltip>}
  </div>;
}

export function CleanupCases({ note = "Dismissal only hides a case from Inbox. Files, leases and archive obligations stay unchanged." }: { note?: string }) {
  const state = useContext(CleanupContext);
  const { snoozes, snoozeCleanup } = useContext(CleanupSnoozesContext);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Awaited<ReturnType<typeof api.cleanupCases>>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const revision = state?.capability && state.revision;
  useEffect(() => {
    if (revision === undefined) return;
    let cancelled = false;
    void api.cleanupCases(offset).then(next => {
      if (cancelled) return;
      if (next && offset >= next.total && offset) setOffset(0);
      else setPage(next);
    });
    return () => { cancelled = true; };
  }, [revision, offset]);
  const cardUntil = cleanupSnoozedUntil(CLEANUP_CARD_ITEM_ID, snoozes);
  // With no case left, a hidden card still hides the next one, so its line stays.
  if (revision === undefined || !state || (!state.totalCases && cardUntil === null)) return null;
  async function showCard() {
    setBusy(true);
    setError(await snoozeCleanup("card", null) ?? "");
    setBusy(false);
  }
  /** End whatever hides the case: its period, its dismissal until something changes, or both. */
  async function reopen(c: CleanupCase, basis: number | undefined, timed: boolean) {
    setBusy(true);
    setError("");
    try {
      if (basis !== undefined) {
        const { itemId, occurrence } = cleanupCaseKey(c);
        const result = await api.dismissAttentionItems([{ itemId, basis, occurrence: CLEANUP_CASE_CLEARED, reopen: occurrence }]);
        if (!result.ok) return setError(result.error ?? "Check the latest cases and try again.");
      }
      if (timed) setError(await snoozeCleanup([c.caseId], null) ?? "");
    } catch {
      setError("Couldn’t reopen this case. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }
  return <section className="wt-group" aria-label="Cleanup cases">
    <h3>Cleanup cases ({state.totalCases ?? 0})</h3>
    <p className="wt-group-note">{note}</p>
    {cardUntil !== null && <div className="wt-case">
      <span>Worktree cleanup is hidden from Inbox until {returnTime(cardUntil)}, including anything new.</span>
      <Tooltip label="Return the Worktree cleanup card to Inbox now">
        <button className="btn" disabled={busy} type="button" onClick={() => void showCard()}>Show Worktree cleanup in Inbox</button>
      </Tooltip>
    </div>}
    {error && <p role="alert">{error}</p>}
    {page === null && <p role="alert">Couldn’t load cleanup cases.</p>}
    {page?.issues.map(issue => {
      const c = issue.recovery;
      const basis = page.dismissed[c.caseId];
      const until = cleanupSnoozedUntil(cleanupCaseKey(c).itemId, snoozes);
      return <div className="wt-case" key={issue.id}>
        <div><strong>{issue.label}</strong> · {issue.ownership.kind === "task" ? issue.ownership.taskStatus : issue.ownership.kind}
          <div>{issue.reason}</div>
          <CleanupDetails issue={issue} />
          {until !== null && <div>Hidden from Inbox until {returnTime(until)}</div>}
        </div>
        {basis !== undefined || until !== null ? <Tooltip label="Return this cleanup case to Inbox">
          <button className="btn" disabled={busy} type="button" onClick={() => void reopen(c, basis, until !== null)}>Show in Inbox</button>
        </Tooltip> : <span className="dim">Undismissed</span>}
      </div>;
    })}
    {page && page.total > WORKTREE_CLEANUP_ISSUE_LIMIT && <div className="wt-slot-actions">
      <Tooltip label="Show the previous page of cleanup cases">
        <button className="btn" type="button" disabled={!offset} onClick={() => setOffset(offset - WORKTREE_CLEANUP_ISSUE_LIMIT)}>Previous cases</button>
      </Tooltip>
      <Tooltip label="Show the next page of cleanup cases">
        <button className="btn" type="button" disabled={offset + page.issues.length >= page.total} onClick={() => setOffset(offset + WORKTREE_CLEANUP_ISSUE_LIMIT)}>Next cases</button>
      </Tooltip>
    </div>}
  </section>;
}
