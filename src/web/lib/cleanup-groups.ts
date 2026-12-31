import {
  canSelectCleanupCase, cleanupCaseKey, cleanupReasons, cleanupSnoozedUntil, isInboxCleanableTaskStatus, ordinaryCleanupBlocker,
  type AttentionSnoozeTimes, type CleanupCasePage, type WorktreeCleanupIssue,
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
  if (issue.ownership.kind === "task" && issue.ownership.taskStatus === "hibernated") return false;
  return issue.recovery ? canSelectCleanupCase(issue.recovery) : isIssueCleanable(issue);
}

/** A list that keeps changing is given up on, and nothing is dismissed. */
const MAX_PAGE_RESTARTS = 3;

/**
 * The dismissal keys of every case the Inbox still shows, over all pages, or null when a page cannot
 * be read. A case already hidden for a period is left to it, so its return time still holds.
 * Pages are read by offset, so a list that changes between them is read again from the start.
 */
export async function visibleCaseKeys(
  read: (offset: number) => Promise<CleanupCasePage | null>, snoozes: AttentionSnoozeTimes | null, now = Date.now(),
) {
  const keys = new Map<string, ReturnType<typeof cleanupCaseKey>>();
  let revision: number | null = null;
  let restarts = 0;
  for (let offset = 0, total = 1; offset < total;) {
    const page = await read(offset);
    if (!page) return null;
    if (offset > 0 && page.revision !== revision) {
      if (++restarts > MAX_PAGE_RESTARTS) return null;
      keys.clear();
      offset = 0;
      continue;
    }
    revision = page.revision;
    for (const { recovery } of page.issues) {
      const key = cleanupCaseKey(recovery);
      if (!(recovery.caseId in page.dismissed) && cleanupSnoozedUntil(key.itemId, snoozes, now) === null) keys.set(key.itemId, key);
    }
    if (!page.issues.length) break;
    offset += page.issues.length;
    total = page.total;
  }
  return [...keys.values()];
}

function hasLocalWork(issue: WorktreeCleanupIssue): boolean {
  return issue.blockingFilesTotal > 0 || issue.unpushedCommitsTotal > 0
    || issue.risks.some((risk) => risk === "local-changes" || risk === "unpushed-commits");
}

/** The checkout's state in a few words, for a case with no files or commits to count. */
const SHORT_PRESENCE = {
  "missing": "Checkout missing",
  "missing-registered": "Checkout missing",
  "registered": "No local work found",
  "unregistered": "No local work found",
  "unknown": "Couldn’t check for local work",
} satisfies Record<NonNullable<WorktreeCleanupIssue["recovery"]>["presence"], string>;

/**
 * What deleting a case costs, in words. `loss` marks work that is nowhere else, or was not checked.
 * Ignored files are named but not marked: nearly every checkout has some, mostly installed packages.
 */
export function cleanupCost(issue: WorktreeCleanupIssue): { text: string; loss: boolean } {
  const { recovery, blockingFilesTotal: files, unpushedCommitsTotal: commits, branch } = issue;
  if (!recovery) return { text: SHORT_PRESENCE.unknown, loss: true };
  if (ordinaryCleanupBlocker(issue) === "locked") return { text: "In use, so it is skipped", loss: false };
  const only = [
    files > 0 && `${files} local ${files === 1 ? "file" : "files"}`,
    commits > 0 && !branch && `${commits} unpushed ${commits === 1 ? "commit" : "commits"}`,
  ].filter((part) => typeof part === "string");
  const kept = commits > 0 && branch
    ? commits === 1 ? "1 unpushed commit stays on its branch" : `${commits} unpushed commits stay on their branch` : null;
  if (only.length > 0) {
    const one = only.length === 1 && (files || commits) === 1;
    return { text: [`${only.join(" and ")} ${one ? "is" : "are"} only here`, kept].filter(Boolean).join(". "), loss: true };
  }
  // A failed read also counts no files, and says nothing about local work.
  const unread = !recovery.presence.startsWith("missing") && !recovery.previewKnown;
  if (kept) return unread ? { text: `${kept}. ${SHORT_PRESENCE.unknown}`, loss: true } : { text: kept, loss: false };
  const ignored = recovery.checkout?.ignoredPaths?.[0];
  if (ignored) return { text: `Only ignored files, like ${ignored}`, loss: false };
  return unread ? { text: SHORT_PRESENCE.unknown, loss: true }
    : { text: SHORT_PRESENCE[recovery.presence], loss: recovery.presence === "unknown" };
}

/** Whether Delete on the card can remove the case: the server verified its one finished-task checkout. */
export function isIssueDeletable(issue: WorktreeCleanupIssue): boolean {
  if (issue.ownership.kind === "task" && issue.ownership.taskStatus === "hibernated") return false;
  return !!issue.recovery?.checkout;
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
