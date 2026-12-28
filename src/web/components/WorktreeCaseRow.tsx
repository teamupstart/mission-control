import { ChevronRight, File, GitCommitHorizontal } from "lucide-react";
import { useId, useState } from "react";
import { cleanupReasons, ordinaryCleanupBlocker, type CleanupTargetResult, type WorktreeCleanupIssue } from "@shared/worktree-automatic-cleanup.ts";
import { isIssueSelectable } from "../lib/cleanup-groups.ts";
import { useCopyFeedback } from "../lib/clipboard.ts";
import { formatBytes, relativeTime } from "../lib/format.ts";
import { presence } from "./CleanupCases.tsx";
import { cleanupOutcomes } from "./CleanupResults.tsx";
import { Icon } from "./Icon.tsx";
import { RecordRecovery } from "./RecordRecovery.tsx";
import { Tooltip } from "./Tooltip.tsx";

export interface WorktreeStatusBadge {
  label: string;
  tone: "completed" | "failed" | "cancelled" | "active" | "unowned" | "danger";
}

export function issueStatusBadge(issue: WorktreeCleanupIssue): WorktreeStatusBadge {
  if (issue.ownership.kind === "task") {
    switch (issue.ownership.taskStatus) {
      case "done":
        return { label: "Completed", tone: "completed" };
      case "failed":
        return { label: "Failed", tone: "failed" };
      case "cancelled":
        return { label: "Cancelled", tone: "cancelled" };
      case "running":
        return { label: "Active · Running", tone: "active" };
      case "dispatching":
        return { label: "Active · Dispatching", tone: "active" };
      case "hibernated":
        return { label: "Hibernated", tone: "active" };
      case "backlog":
        return { label: "Backlog", tone: "active" };
    }
  }
  if (issue.ownership.kind === "deleted-task") {
    return { label: "Deleted task", tone: "unowned" };
  }
  switch (issue.targetKind) {
    case "registered-leftover":
      return { label: "Unowned · Registered", tone: "unowned" };
    case "unknown-repository":
      return { label: "Unknown repo", tone: "danger" };
    case "holding-entry":
      return { label: "Holding error", tone: "danger" };
    case "pool-slot":
      return { label: "Quarantined slot", tone: "unowned" };
    default:
      return { label: "Unowned · Leftover", tone: "unowned" };
  }
}

function inlineRiskCallout(issue: WorktreeCleanupIssue): string | null {
  if (issue.targetKind === "unknown-repository") {
    return "Unknown repository folder: removing it deletes this directory from disk permanently.";
  }
  if (issue.targetKind === "holding-entry") {
    return "Stuck holding-area entry: force-purging permanently deletes its remaining held files.";
  }
  if (issue.ownership.kind === "task" && issue.ownership.terminal && !issue.ownership.completed) {
    return "Incomplete task: local changes or unpushed commits may contain unfinished work.";
  }
  return null;
}

function prStateLabel(state: "open" | "merged" | "closed" | null): string {
  if (state === "merged") return "Merged";
  if (state === "closed") return "Closed";
  return "Open";
}

/** The checkout's state in a few words, for a case with no files or commits to count. */
const SHORT_PRESENCE = {
  "missing": "Checkout missing",
  "missing-registered": "Checkout missing",
  "registered": "No local work found",
  "unregistered": "Unregistered",
  "unknown": "Unverified",
} satisfies Record<keyof typeof presence, string>;

function count(total: number, one: string, many: string): string {
  return `${total} ${total === 1 ? one : many}`;
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface WorktreeCaseRowProps {
  issue: WorktreeCleanupIssue;
  /** The recovery preview keeps destructive actions separate from checkbox selection. */
  inspect: boolean;
  checked: boolean;
  busy: boolean;
  /** The newest saved check of this case, when the loaded history holds one. */
  lastCheck?: CleanupTargetResult;
  now: number;
  onToggle: (id: string, checked: boolean) => void;
  onCheckout?: (id: string, action: "save" | "delete") => void;
  onDismiss?: (ids: string[]) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorktreeSettings?: () => void;
}

/**
 * One cleanup case: a line to scan and select, and under it the files, paths and recovery for that
 * case. The details stay mounted while closed, so a recovery message or review outlives a toggle.
 */
export function WorktreeCaseRow({
  issue, inspect, checked, busy, lastCheck, now, onToggle, onCheckout, onDismiss, onOpenSession, onOpenWorktreeSettings,
}: WorktreeCaseRowProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const copy = useCopyFeedback({ resetOn: issue.path });
  const selectable = isIssueSelectable(issue);
  const status = issueStatusBadge(issue);
  const riskNote = inspect ? null : inlineRiskCallout(issue);
  const task = issue.ownership.kind === "task" ? issue.ownership : null;
  const { recovery } = issue;
  const checkout = inspect && onCheckout && recovery?.checkout;
  const ignored = checkout && checkout.ignoredPaths;
  const warning = useId();
  const dismiss = inspect && <Tooltip label="Hide this case until it changes or you reopen it in Worktrees. Automatic cleanup continues.">
    <button type="button" className="btn btn-ghost" disabled={busy}
      onClick={() => onDismiss?.([issue.id])}>Dismiss for now</button>
  </Tooltip>;
  const purpose = inspect ? "inspection or dismissal" : "cleanup";
  const meta = [
    issue.repoName,
    issue.branch,
    issue.slotOrdinal !== null ? `slot #${issue.slotOrdinal}` : null,
    issue.checkoutCount > 1 ? `${issue.checkoutCount} checkouts` : null,
  ].filter(Boolean).join(" · ");
  const local = issue.blockingFilesTotal > 0 || issue.unpushedCommitsTotal > 0;

  return <>
    <tr className={`wt-case-row${checked ? " is-selected" : ""}`}>
      <td className="wt-case-select">
        <Tooltip label={selectable ? `Select ${issue.label} for ${inspect ? purpose : "permanent cleanup"}`
          : `${status.label} tasks cannot be cleaned up from the inbox`}>
          <input
            type="checkbox"
            checked={checked}
            disabled={!selectable || busy}
            aria-label={selectable ? `Select ${issue.label} for ${purpose}` : `Cannot select ${issue.label} (${status.label})`}
            onChange={(event) => onToggle(issue.id, event.target.checked)}
          />
        </Tooltip>
      </td>
      <td className="wt-case-name">
        <Tooltip label={`${open ? "Hide" : "Show"} files, path and recovery for ${issue.label}`}>
          <button type="button" className="wt-case-toggle" aria-expanded={open} aria-controls={detailsId}
            onClick={() => setOpen(!open)}>{issue.label}</button>
        </Tooltip>
        {meta && <div className="wt-inbox-meta">{meta}</div>}
        {riskNote && <div className="wt-inbox-risk-callout">{riskNote}</div>}
      </td>
      <td className="wt-case-status">
        <span className={`wt-inbox-status is-${status.tone}`}>{status.label}</span>
        {task && (task.prState || task.prNumber !== null) && (
          task.prUrl ? (
            <Tooltip label="Open pull request on GitHub">
              <a
                className={`wt-inbox-pr is-${task.prState ?? "open"}`}
                href={task.prUrl}
                target="_blank"
                rel="noreferrer noopener"
              >
                PR {task.prNumber !== null ? `#${task.prNumber} ` : ""}
                {prStateLabel(task.prState)}
              </a>
            </Tooltip>
          ) : (
            <span className={`wt-inbox-pr is-${task.prState ?? "open"}`}>
              PR {task.prNumber !== null ? `#${task.prNumber} ` : ""}
              {prStateLabel(task.prState)}
            </span>
          )
        )}
      </td>
      <td className="wt-case-work">
        {issue.blockingFilesTotal > 0 && <span><Icon icon={File} size="sm" />{count(issue.blockingFilesTotal, "file", "files")}</span>}
        {issue.unpushedCommitsTotal > 0 && <span><Icon icon={GitCommitHorizontal} size="sm" />{issue.unpushedCommitsTotal} unpushed</span>}
        {!local && recovery && <span className="dim">
          {/* A failed read also counts no files, and says nothing about local work. */}
          {SHORT_PRESENCE[recovery.presence === "registered" && !recovery.previewKnown ? "unknown" : recovery.presence]}
        </span>}
      </td>
      <td className="wt-case-size">{issue.diskBytes !== null ? formatBytes(issue.diskBytes) : "Unknown"}</td>
      <td className="wt-case-chevron"><Icon icon={ChevronRight} size="sm" /></td>
    </tr>
    {inspect && <tr className="wt-case-open wt-checkout-actions">
      <td colSpan={6}>
        <div role="group" aria-label={`Actions for ${issue.label}`}>
          {ignored && <div className="wt-inbox-meta" id={warning + "-ignored"}>
            Save blocked by ignored paths including <code>{ignored.slice(0, 3).join(", ")}</code>.
            Move them somewhere safe, then recheck.
          </div>}
          <div className="wt-case-actions">
            {checkout && <Tooltip label="Verify local files in Archives before cleanup. Stop if any files cannot be protected.">
              <button type="button" className="btn btn-primary" disabled={busy}
                aria-describedby={ignored ? warning + "-ignored" : warning}
                onClick={() => onCheckout(issue.id, "save")}>
                {checkout.provider === "mission" ? "Save files & free slot" : "Save files & remove worktree"}
              </button>
            </Tooltip>}
            {dismiss}
            {checkout && <Tooltip label="Permanently discard this checkout and its local files">
              <button type="button" className="btn btn-danger-ghost" disabled={busy} aria-describedby={warning}
                onClick={() => onCheckout(issue.id, "delete")}>Delete worktree</button>
            </Tooltip>}
          </div>
          {checkout && <div className="wt-inbox-meta" id={warning}>
            Save puts local files in Archives. Delete discards all local files, including ignored files. No backup or undo.
            Both keep branches.
          </div>}
        </div>
      </td>
    </tr>}
    <tr id={detailsId} className="wt-case-open" hidden={!open}>
      <td colSpan={6}>
        <p>{sentence(issue.reason)}</p>
        {issue.blockingFiles.length > 0 && (
          <div className="wt-inbox-detail-group">
            <div className="wt-inbox-detail-heading">
              Blocking files ({issue.blockingFilesTotal})
            </div>
            <ul className="wt-inbox-file-list">
              {issue.blockingFiles.map((file, idx) => (
                <li key={`${file.status}:${file.path}:${idx}`}>
                  <span className="wt-inbox-file-status">{file.status}</span>
                  <code className="wt-inbox-file-path">{file.path}</code>
                  {file.bytes !== null && (
                    <span className="dim"> ({formatBytes(file.bytes)})</span>
                  )}
                </li>
              ))}
            </ul>
            {issue.blockingFilesTotal > issue.blockingFiles.length && (
              <div className="dim wt-inbox-detail-more">
                +{issue.blockingFilesTotal - issue.blockingFiles.length} more files
              </div>
            )}
          </div>
        )}
        {issue.unpushedCommits.length > 0 && (
          <div className="wt-inbox-detail-group">
            <div className="wt-inbox-detail-heading">
              Unpushed commits ({issue.unpushedCommitsTotal})
            </div>
            <ul className="wt-inbox-commit-list">
              {issue.unpushedCommits.map((commit) => (
                <li key={commit.sha}>
                  <code className="wt-inbox-commit-sha">{commit.sha}</code>{" "}
                  <span>{commit.subject}</span>
                </li>
              ))}
            </ul>
            {issue.unpushedCommitsTotal > issue.unpushedCommits.length && (
              <div className="dim wt-inbox-detail-more">
                +{issue.unpushedCommitsTotal - issue.unpushedCommits.length} more commits
              </div>
            )}
          </div>
        )}
        <dl className="wt-case-facts">
          {recovery && <><dt>Checkout</dt><dd>{presence[recovery.presence]}</dd>
            <dt>Blocked by</dt><dd>{cleanupReasons[ordinaryCleanupBlocker(issue)]}</dd></>}
          <dt>Path</dt>
          <dd><code>{issue.path || "Path unknown"}</code>{issue.path && <>{" "}<Tooltip label="Copy the checkout path to the clipboard">
            <button className="wt-inbox-inline-link" type="button" onClick={() => void copy.copy(issue.path)}>
              {copy.copied ? "Copied" : "Copy path"}
            </button>
          </Tooltip></>}</dd>
          <dt>Repository</dt><dd>{issue.repoRoot ? <code>{issue.repoRoot}</code> : "Repository unknown"}</dd>
          <dt>Flagged</dt><dd>{relativeTime(issue.detectedAt, now)}</dd>
          {lastCheck && <><dt>Last check</dt>
            <dd>{sentence(cleanupOutcomes[lastCheck.outcome])} · {relativeTime(lastCheck.updatedAt, now)}</dd></>}
          {recovery?.submission && <><dt>Archive</dt><dd><code>{recovery.submission.archiveId}</code></dd></>}
          {recovery && !recovery.previewKnown && <><dt>Contents</dt><dd>Couldn’t check files or commits</dd></>}
        </dl>
        <div className="wt-case-actions">
          <RecordRecovery issue={issue} />
          {task?.sessionId && onOpenSession ? (!selectable || inspect) && (
            <Tooltip label="Open this active task's session">
              <button type="button" className="btn btn-ghost" onClick={() => onOpenSession(task.sessionId!)}>Open session</button>
            </Tooltip>
          ) : !selectable && onOpenWorktreeSettings && (
            <Tooltip label="Open Settings > Worktrees to inspect this worktree">
              <button type="button" className="btn btn-ghost" onClick={onOpenWorktreeSettings}>Settings &gt; Worktrees</button>
            </Tooltip>
          )}
        </div>
      </td>
    </tr>
  </>;
}
