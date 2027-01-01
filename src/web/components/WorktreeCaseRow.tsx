import { ChevronRight, File, GitCommitHorizontal } from "lucide-react";
import { useId, useState } from "react";
import {
  cleanupReasons, ordinaryCleanupBlocker, type CleanupSnoozeDelayId, type CleanupTargetResult, type WorktreeCleanupIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { cleanupCost, isIssueSelectable } from "../lib/cleanup-groups.ts";
import { useCopyFeedback } from "../lib/clipboard.ts";
import { formatBytes, relativeTime } from "../lib/format.ts";
import { presence } from "./CleanupCases.tsx";
import { CleanupDismissMenu } from "./CleanupDismissMenu.tsx";
import { cleanupOutcomes, type DeleteFailure } from "./CleanupResults.tsx";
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

/** Whether the row's code shipped, in one label. A case with no task says what it is instead. */
function shippedPill(issue: WorktreeCleanupIssue): { text: string; tone: string; url: string | null } {
  const task = issue.ownership.kind === "task" ? issue.ownership : null;
  if (!task) {
    const { label, tone } = issueStatusBadge(issue);
    return { text: label, tone: tone === "danger" ? "closed" : "plain", url: null };
  }
  if (task.prState || task.prNumber !== null) {
    const number = task.prNumber === null ? "PR" : `PR #${task.prNumber}`;
    return { text: task.prState ? `${number} ${task.prState}` : number, tone: task.prState ?? "plain", url: task.prUrl };
  }
  const stopped = task.taskStatus === "cancelled" || task.taskStatus === "failed";
  return { text: "No PR", tone: stopped ? "plain" : "none", url: null };
}

const RECOVERY_NOTES = {
  repair: "Its record can be repaired. Open the row to review it.",
  recover: "Its archive can be recovered. Open the row to review it.",
};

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
  onSave?: (id: string) => void;
  onDelete?: (id: string) => void;
  /** Why the last Delete of this case did not remove it. */
  failure?: Pick<DeleteFailure, "reason" | "uncertain">;
  onDismiss?: (ids: string[]) => void;
  /** Hide the case for a period instead. */
  onSnooze?: (ids: string[], delay: CleanupSnoozeDelayId) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorktreeSettings?: () => void;
}

/**
 * One cleanup case: a line to scan and select, and under it the files, paths and recovery for that
 * case. Under the recovery preview the line says whether the code shipped, what deleting the case
 * costs and why a delete failed; its other actions wait in the details. The details stay mounted
 * while closed, so a recovery message or review outlives a toggle.
 */
export function WorktreeCaseRow({
  issue, inspect, checked, busy, lastCheck, now, onToggle, onSave, onDelete, failure, onDismiss, onSnooze, onOpenSession,
  onOpenWorktreeSettings,
}: WorktreeCaseRowProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const copy = useCopyFeedback({ resetOn: issue.path });
  const selectable = isIssueSelectable(issue);
  const status = issueStatusBadge(issue);
  const riskNote = inspect ? null : inlineRiskCallout(issue);
  const task = issue.ownership.kind === "task" ? issue.ownership : null;
  const { recovery } = issue;
  const checkout = inspect ? recovery?.checkout : undefined;
  const savable = !!checkout?.provider && !!onSave;
  const ignored = savable ? checkout.ignoredPaths : undefined;
  const pill = inspect ? shippedPill(issue) : null;
  const warning = useId();
  const cost = cleanupCost(issue);
  const columns = inspect ? 5 : 6;
  const purpose = inspect ? "inspection or dismissal" : "cleanup";
  const meta = [
    issue.repoName,
    issue.branch,
    issue.slotOrdinal !== null ? `slot #${issue.slotOrdinal}` : null,
    issue.checkoutCount > 1 ? `${issue.checkoutCount} checkouts` : null,
  ].filter(Boolean).join(" · ");
  const taskStatus = <>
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
  </>;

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
        {pill && <>{" "}{pill.url ? (
          <Tooltip label="Open pull request on GitHub">
            <a className={`wt-case-pill is-${pill.tone}`} href={pill.url} target="_blank" rel="noreferrer noopener">{pill.text}</a>
          </Tooltip>
        ) : <span className={`wt-case-pill is-${pill.tone}`}>{pill.text}</span>}</>}
        {!inspect && meta && <div className="wt-inbox-meta">{meta}</div>}
        {riskNote && <div className="wt-inbox-risk-callout">{riskNote}</div>}
        {inspect && recovery?.recoveryAction && <div className="wt-inbox-meta">{RECOVERY_NOTES[recovery.recoveryAction]}</div>}
        {failure && <div className="wt-case-fail">
          {failure.uncertain ? "May be partly deleted" : "Not deleted"}: {failure.reason.replace(/\.$/, "")}.
          {checkout && onDelete && <>{" "}<Tooltip label={`Delete ${issue.label} again, right away`}>
            <button type="button" className="wt-case-retry" disabled={busy} onClick={() => onDelete(issue.id)}>Try again</button>
          </Tooltip></>}
        </div>}
      </td>
      {inspect ? <td className={`wt-case-cost${cost.loss ? " is-loss" : ""}`}>{cost.text}</td> : <>
        <td className="wt-case-status">{taskStatus}</td>
        <td className="wt-case-work">
          {issue.blockingFilesTotal > 0 && <span><Icon icon={File} size="sm" />{count(issue.blockingFilesTotal, "file", "files")}</span>}
          {issue.unpushedCommitsTotal > 0 && <span><Icon icon={GitCommitHorizontal} size="sm" />{issue.unpushedCommitsTotal} unpushed</span>}
        </td>
      </>}
      <td className="wt-case-size">{issue.diskBytes !== null ? formatBytes(issue.diskBytes) : inspect ? "Size unknown" : "Unknown"}</td>
      <td className="wt-case-chevron"><Icon icon={ChevronRight} size="sm" /></td>
    </tr>
    <tr id={detailsId} className="wt-case-open" hidden={!open}>
      <td colSpan={columns}>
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
          {inspect && <><dt>Task</dt><dd className="wt-case-task">{taskStatus}</dd></>}
          {inspect && meta && <><dt>Worktree</dt><dd>{meta}</dd></>}
          {recovery && <><dt>Checkout</dt><dd>{presence[recovery.presence]}</dd></>}
          {recovery && !recovery.checkout && <><dt>Blocked by</dt><dd>{cleanupReasons[ordinaryCleanupBlocker(issue)]}</dd></>}
          {checkout && !checkout.provider && recovery?.offBranch && <><dt>Save</dt><dd>{cleanupReasons.branch}</dd></>}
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
        {inspect && <div className="wt-checkout-actions" role="group" aria-label={`Actions for ${issue.label}`}>
          {ignored && <div className="wt-inbox-meta" id={warning + "-ignored"}>
            Save blocked by ignored paths including <code>{ignored.slice(0, 3).join(", ")}</code>.
            Move them somewhere safe, then recheck.
          </div>}
          <div className="wt-case-actions">
            {savable && <Tooltip label="Verify local files in Archives before cleanup. Stop if any files cannot be protected.">
              <button type="button" className="btn btn-primary" disabled={busy}
                aria-describedby={ignored ? warning + "-ignored" : warning}
                onClick={() => onSave(issue.id)}>
                {checkout.provider === "mission" ? "Save files & free slot" : "Save files & remove worktree"}
              </button>
            </Tooltip>}
            <CleanupDismissMenu className="btn" text="Dismiss" label={`Dismiss ${issue.label}`} title="Hide this worktree for"
              change="Comes back when this worktree changes" disabled={busy}
              onTimed={(delay) => onSnooze?.([issue.id], delay)} onUntilChange={() => onDismiss?.([issue.id])} />
            {checkout && onDelete && <Tooltip label="Permanently discard this checkout and its local files">
              <button type="button" className="btn btn-danger-outline" disabled={busy} aria-describedby={warning}
                onClick={() => onDelete(issue.id)}>Delete worktree</button>
            </Tooltip>}
          </div>
          {checkout && <div className="wt-inbox-meta" id={warning}>
            {savable && "Save puts local files in Archives. "}Delete discards all local files, including ignored files.
            No backup or undo. {savable ? "Both keep branches." : "Branches stay."}
          </div>}
        </div>}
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
