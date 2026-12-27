import {
  canSelectCleanupCase, cleanupReasons, isInboxCleanableTaskStatus, ordinaryCleanupBlocker, type WorktreeCleanupIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { formatBytes } from "./format.ts";

/**
 * How the worktree cleanup card groups its cases: by what each one asks of the operator. Pure, and
 * read from the app's own blocker, so a group never disagrees with the reason inside a case.
 */

export type CleanupGroupId = "repair" | "keep" | "inspect" | "locked";
export interface CleanupGroup {
  id: CleanupGroupId;
  title: string;
  note: string;
  issues: WorktreeCleanupIssue[];
}
type GroupText = { id: CleanupGroupId; title: string; note: string };

const INSPECT_GROUPS: GroupText[] = [
  { id: "repair", title: "Can be repaired", note: "The records or the archive can be recovered. Review each one." },
  { id: "keep", title: "Has work to keep", note: cleanupReasons.local },
  { id: "inspect", title: "Inspect first", note: "Open a case to see what blocks it." },
  { id: "locked", title: "In use", note: cleanupReasons.locked },
];
/** Without the recovery preview nothing can be repaired, and Clean up removes: say what that costs. */
const REMOVAL_GROUPS: GroupText[] = [
  { id: "keep", title: "Would lose work", note: "Clean up discards these files and commits." },
  { id: "inspect", title: "No local work listed", note: "No changed files or unpushed commits were listed." },
  { id: "locked", title: "Skipped", note: "Clean up leaves these alone." },
];

export function isIssueCleanable(issue: WorktreeCleanupIssue): boolean {
  if (!issue.cleanable) return false;
  if (issue.ownership.kind === "task") {
    return isInboxCleanableTaskStatus(issue.ownership.taskStatus);
  }
  return true;
}

/** Whether the card's checkbox can select the case: any unlocked case, or without recovery a removable one. */
export function isIssueSelectable(issue: WorktreeCleanupIssue): boolean {
  return issue.recovery ? canSelectCleanupCase(issue.recovery) : isIssueCleanable(issue);
}

function hasLocalWork(issue: WorktreeCleanupIssue): boolean {
  return issue.blockingFilesTotal > 0 || issue.unpushedCommitsTotal > 0
    || issue.risks.some((risk) => risk === "local-changes" || risk === "unpushed-commits");
}

function groupOf(issue: WorktreeCleanupIssue, inspect: boolean): CleanupGroupId {
  if (!inspect) return !isIssueSelectable(issue) ? "locked" : hasLocalWork(issue) ? "keep" : "inspect";
  const blocker = ordinaryCleanupBlocker(issue);
  if (blocker === "locked") return "locked";
  if (issue.recovery?.recoveryAction) return "repair";
  // Asked of the case, not of `blocker`: an archive or holding hold outranks local work there.
  return hasLocalWork(issue) ? "keep" : "inspect";
}

/** The groups that hold a case, in the order the card draws them. Cases keep the daemon's order. */
export function cleanupGroups(issues: readonly WorktreeCleanupIssue[], inspect: boolean): CleanupGroup[] {
  return (inspect ? INSPECT_GROUPS : REMOVAL_GROUPS)
    .map((group) => ({ ...group, issues: issues.filter((issue) => groupOf(issue, inspect) === group.id) }))
    .filter((group) => group.issues.length > 0);
}

/** The size of a set of cases in words, or null when none of them has been measured. */
export function diskSize(issues: readonly WorktreeCleanupIssue[]): string | null {
  const known = issues.flatMap((issue) => (issue.diskBytes === null ? [] : [issue.diskBytes]));
  if (known.length === 0) return null;
  const total = formatBytes(known.reduce((sum, bytes) => sum + bytes, 0));
  return known.length < issues.length ? `at least ${total}` : total;
}
