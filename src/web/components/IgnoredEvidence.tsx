import { WORKTREE_EVIDENCE_CLEANUP_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { AutomaticCleanupMode, AutomaticCleanupView, IgnoredEvidenceDueEntry, IgnoredEvidenceSummary } from "@shared/worktree-automatic-cleanup.ts";
import { formatBytes, relativeTime, untilTime } from "../lib/format.ts";
import { counted } from "../lib/worktree-action-copy.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { useIgnoredEvidence } from "../useIgnoredEvidence.ts";
import { Tooltip } from "./Tooltip.tsx";

interface Props {
  view: AutomaticCleanupView;
  /** `split` draws it in the split view's Cleanup tab, `classic` in Automatic cleanup settings. */
  layout: "classic" | "split";
  pending: string | null;
  /** The panel's own action runner: it owns the busy state, the failure line and the refresh. */
  act: (label: string, run: () => Promise<{ ok: boolean; error?: string }>) => Promise<void>;
  refresh: () => Promise<void>;
  now: number;
}

const APPROVE = "approve-legacy-evidence";

const copies = (count: number) => counted(count, "copy", "copies");

/** Each panel's own name for the mode that only reports. */
const dryRunName = (layout: Props["layout"]) => (layout === "split" ? "Preview only" : "Dry run");

/** When the next copy goes, in terms of what has to happen first. */
function nextPurge(summary: IgnoredEvidenceSummary, mode: AutomaticCleanupMode, layout: Props["layout"], now: number): string {
  if (mode === "off") return "Automatic cleanup is off, so none is scheduled for deletion.";
  // `nextPurgeAt` is the next end date still ahead, so what is already due is said first.
  if (summary.dueCount === 0) {
    return summary.nextPurgeAt === null ? "None is scheduled for deletion." : `The next is due ${untilTime(summary.nextPurgeAt, now)}.`;
  }
  if (mode === "dry-run") return `${copies(summary.dueCount)} due now. ${dryRunName(layout)} deletes nothing.`;
  if (!summary.legacyPendingApproval) return `${copies(summary.dueCount)} due now and deleted at the next sweep.`;
  const going = summary.dueCount - summary.legacyDueCount;
  return `${copies(summary.legacyDueCount)} due now, waiting for your approval.${going > 0 ? ` ${counted(going, "other")} deleted at the next sweep.` : ""}`;
}

/**
 * The ignored files automatic cleanup kept from removed worktrees: what is there, every copy that
 * is due, and the one approval copies from before manifests need. Shown in both Worktrees layouts
 * while `worktree-evidence-cleanup` is on and the daemon reported them.
 */
export function IgnoredEvidence(props: Props): React.JSX.Element | null {
  const enabled = useFeatureFlag(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID);
  const summary = props.view.ignoredEvidence;
  return enabled && summary ? <IgnoredEvidenceSection {...props} summary={summary} /> : null;
}

function IgnoredEvidenceSection({ summary, view, layout, pending, act, refresh, now }: Props & { summary: IgnoredEvidenceSummary }): React.JSX.Element {
  const evidence = useIgnoredEvidence(summary, refresh);
  const { items, remaining, loading, loadFailed, loadMore, notice } = evidence;
  const split = layout === "split";
  const hint = split ? "wtv-note" : "settings-hint";
  const heading = "Ignored files from removed worktrees";
  // The daemon sizes copies after it lists them, and sends the list again once it has.
  const sizing = summary.dueEntries.some((entry) => entry.bytes === null);
  const status = (
    <p className={hint} role="status">
      <strong>{copies(summary.totalCount)}</strong> kept ({sizing && "at least "}{formatBytes(summary.totalBytes)}).{" "}
      {summary.protectedCount > 0 && <>{summary.protectedCount} protected while the worktree can still be restored. </>}
      {summary.totalCount > 0 && nextPurge(summary, view.mode, layout, now)}
    </p>
  );
  return (
    <section className={split ? "wtv-block" : "wt-sweep-holding"} aria-label={heading}>
      {split ? <header><div><h3>{heading}</h3>{status}</div></header> : <><h5 className="wt-evidence-title">{heading}</h5>{status}</>}
      {notice && (
        <p className="settings-error" role="alert">
          {notice === "refused"
            ? "The list changed before it was approved, so nothing was approved or deleted. Review the current list again."
            : "The list changed since it was shown. Review it again before approving."}
        </p>
      )}
      <LegacyApproval summary={summary} evidence={evidence} layout={layout} pending={pending}
        onApprove={() => void act(APPROVE, evidence.approve)} />
      {items.length > 0 && <DueList items={items} split={split} now={now} />}
      {(remaining > 0 || loadFailed || summary.dueCount > summary.dueEntries.length) && (
        <div className={split ? "wtv-list-more" : "wt-sweep-more"}>
          <span className={hint} role="status">
            {loadFailed ? "More copies could not be loaded." : `Showing ${items.length} of ${summary.dueCount}, oldest first.`}
          </span>
          {(remaining > 0 || loadFailed) && (
            <Tooltip label={loadFailed ? "Ask for the next copies again" : "Load the next copies, up to 50"}>
              <button className={`btn btn-ghost${split ? " btn-sm" : ""}`} type="button" disabled={loading || pending !== null} onClick={loadMore}>
                {loading ? "Loading…" : loadFailed ? "Try again" : "Show more"}
              </button>
            </Tooltip>
          )}
        </div>
      )}
    </section>
  );
}

/** Copies made before each one recorded its own checkout are deleted only once someone agrees to it. */
function LegacyApproval({ summary, evidence, layout, pending, onApprove }: {
  summary: IgnoredEvidenceSummary;
  evidence: ReturnType<typeof useIgnoredEvidence>;
  layout: Props["layout"];
  pending: string | null;
  onApprove: () => void;
}): React.JSX.Element | null {
  if (summary.legacyDueCount === 0) return null;
  const legacy = evidence.items.filter((item) => item.legacy);
  const measured = legacy.every((item) => item.bytes !== null);
  const bytes = formatBytes(legacy.reduce((sum, item) => sum + (item.bytes ?? 0), 0));
  const what = `${counted(summary.legacyDueCount, "legacy copy", "legacy copies")}${evidence.reviewed ? ` (${measured ? "" : "at least "}${bytes})` : ""}`;
  if (!summary.legacyPendingApproval) {
    return (
      <p className="wt-evidence-approval" role="status">
        <span><strong>Approved.</strong> {what} will be deleted at the next sweep with automatic cleanup On.</span>
      </p>
    );
  }
  return (
    <div className="wt-evidence-approval is-pending">
      <span id="legacy-drain-hint">
        <strong>{what}</strong> {summary.legacyDueCount === 1 ? "was" : "were"} made before copies expired by themselves and {summary.legacyDueCount === 1 ? "needs" : "need"} your
        approval. Once approved, the next sweep with automatic cleanup On deletes them for good. Copies
        whose worktree can still be restored stay.
        {!evidence.reviewed && " Show every copy first."}
      </span>
      <Tooltip label={evidence.reviewed
        ? `Let the next On sweep delete the listed legacy copies. ${dryRunName(layout)} and Off still delete nothing`
        : "Press Show more until every copy is listed"}>
        <button className={`btn btn-secondary${layout === "split" ? " btn-sm" : ""}`} type="button" aria-describedby="legacy-drain-hint"
          disabled={pending !== null || evidence.loading || !evidence.reviewed || summary.listingFingerprint === null} onClick={onApprove}>
          {pending === APPROVE ? "Approving…" : "Approve legacy drain"}
        </button>
      </Tooltip>
    </div>
  );
}

function DueList({ items, split, now }: { items: IgnoredEvidenceDueEntry[]; split: boolean; now: number }): React.JSX.Element {
  const label = "Ignored-file copies due for deletion";
  const detail = (item: IgnoredEvidenceDueEntry) => `Kept ${relativeTime(item.createdAt, now)}${item.interruptedPurge ? ". Its deletion was interrupted" : ""}`;
  const size = (item: IgnoredEvidenceDueEntry) => (item.bytes === null ? "Size not measured" : formatBytes(item.bytes));
  if (split) {
    return (
      <ul className="wtv-list wt-evidence-list" aria-label={label}>
        {items.map((item) => (
          <li key={item.id}>
            <span className="wtv-list-main">
              <Tooltip label={item.id}><span>{item.checkoutName}</span></Tooltip>
              <small>{detail(item)}{item.legacy ? ". Legacy" : ""}</small>
            </span>
            <span className="wtv-list-size">{size(item)}</span>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="wt-legacy-list wt-evidence-list" role="list" aria-label={label}>
      {items.map((item) => (
        <article role="listitem" className="wt-legacy-row" key={item.id}>
          <div>
            <span className="wt-chip wt-chip-neutral">{item.legacy ? "legacy" : "due"}</span>
            <Tooltip label={item.id}><code>{item.checkoutName}</code></Tooltip>
            <p>{size(item)} · {detail(item)}</p>
          </div>
        </article>
      ))}
    </div>
  );
}
