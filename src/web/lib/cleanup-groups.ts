import {
  canSelectCleanupCase, cleanupCaseKey, cleanupReasons, cleanupSnoozedUntil, isInboxCleanableTaskStatus, ordinaryCleanupBlocker,
  type AttentionSnoozeTimes, type CleanupCasePage, type WorktreeCleanupIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { formatBytes } from "./format.ts";

/**
 * How the worktree cleanup card groups its cases. Under the recovery preview the question is whether
 * the code shipped, because every finished worktree can be deleted. The older card groups by what
 * Clean up would cost. Pure, so a group never disagrees with what its rows say.
 */

export type CleanupGroupId = "shipped" | "unmerged" | "stopped" | "keep" | "inspect" | "locked";
export interface CleanupGroup {
  id: CleanupGroupId;
  title: string;
  note: string;
  issues: WorktreeCleanupIssue[];
}
type GroupText = { id: CleanupGroupId; title: string; note: string };

const SHIPPED_GROUPS: GroupText[] = [
  { id: "shipped", title: "Shipped", note: "The pull request merged." },
  { id: "unmerged", title: "Finished without a merged PR", note: "Check these before you delete them." },
  { id: "stopped", title: "Stopped", note: "Cancelled or failed." },
  { id: "locked", title: "In use", note: cleanupReasons.locked },
];
/** Without the recovery preview nothing can be repaired, and Clean up removes: say what that costs. */
const REMOVAL_GROUPS: GroupText[] = [
  { id: "keep", title: "Would lose work", note: "Clean up discards these files and commits." },
  { id: "inspect", title: "No local work listed", note: "No changed files or unpushed commits were listed." },
  { id: "locked", title: "Skipped", note: "Clean up leaves these alone." },
];

/** A task that ended without finishing: its row goes under Stopped, and "No PR" is expected there. */
export function isStoppedTask(task: Extract<WorktreeCleanupIssue["ownership"], { kind: "task" }>): boolean {
  return task.taskStatus === "cancelled" || task.taskStatus === "failed";
}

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
  "registered": "Nothing is only here",
  "unregistered": "No local work found",
  "unknown": "Couldn’t check for local work",
} satisfies Record<NonNullable<WorktreeCleanupIssue["recovery"]>["presence"], string>;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const listed = (parts: readonly string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/**
 * What deleting a case costs, in words. Delete asks for no confirmation, so this line is the only
 * warning: `loss` marks work that is nowhere else, or was not checked. Ignored files are marked only
 * when they are not build output: installed packages and builds are named without a warning.
 */
export function cleanupCost(issue: WorktreeCleanupIssue): { text: string; loss: boolean } {
  const { recovery, blockingFilesTotal: files, unpushedCommitsTotal: commits, branch } = issue;
  if (!recovery) return { text: SHORT_PRESENCE.unknown, loss: true };
  if (ordinaryCleanupBlocker(issue) === "locked") return { text: "In use, so it is skipped", loss: false };
  if (issue.targetKind === "holding-entry") return { text: "The held copy is only here", loss: true };
  const { envFiles, ignoredPaths, ignoredOnlyHere, commitsOnBranch, localElsewhere, unarchived } = recovery.checkout ?? {};
  const onBranch = !!branch || !!commitsOnBranch;
  const local = files - (localElsewhere ?? 0);
  const only = [
    local > 0 && plural(local, "local file"),
    !!envFiles && plural(envFiles, "env file"),
    commits > 0 && !onBranch && plural(commits, "unpushed commit"),
  ].filter((part) => typeof part === "string");
  const kept = commits > 0 && onBranch
    ? commits === 1 ? "1 unpushed commit stays on its branch" : `${commits} unpushed commits stay on their branch` : null;
  const missing = recovery.presence.startsWith("missing");
  // A failed read also counts no files, and says nothing about local work. Beside something that
  // was counted, say it may not be all: a folder with no Git repository is listed one level deep.
  const unread = !missing && (!recovery.previewKnown || recovery.presence === "unknown");
  const unchecked = unread
    ? only.length > 0 || kept ? "Couldn’t check for other local work" : SHORT_PRESENCE.unknown
    : envFiles === null ? "Couldn’t check env files" : ignoredOnlyHere === null ? "Couldn’t check ignored files" : null;
  const others = ignoredOnlyHere && ignoredOnlyHere.count > 1 ? ` and ${ignoredOnlyHere.count - 1} more` : "";
  const ignored = ignoredOnlyHere && `Ignored ${ignoredOnlyHere.path}${others} may be only here`;
  const warnings = [
    only.length > 0 && `${listed(only)} ${only.length === 1 && (local || envFiles || commits) === 1 ? "is" : "are"} only here`,
    ignored,
    kept,
    unchecked,
    unarchived && "Its archive was never saved",
  ].filter((part) => typeof part === "string");
  const loss = only.length > 0 || !!ignored || unchecked !== null || !!unarchived;
  if (missing) return { text: [SHORT_PRESENCE.missing, ...warnings].join(". "), loss };
  if (warnings.length > 0) return { text: warnings.join(". "), loss };
  return { text: files === 0 && ignoredPaths?.[0] ? `Only ignored files, like ${ignoredPaths[0]}` : SHORT_PRESENCE[recovery.presence], loss };
}

/** Whether Delete on the card can remove the case: the server saw that its owner has finished. */
export function isIssueDeletable(issue: WorktreeCleanupIssue): boolean {
  if (issue.ownership.kind === "task" && issue.ownership.taskStatus === "hibernated") return false;
  return !!issue.recovery?.checkout;
}

/** "Shipped" means the task's pull request for this checkout merged. */
function shippedGroupOf(issue: WorktreeCleanupIssue): CleanupGroupId {
  if (ordinaryCleanupBlocker(issue) === "locked") return "locked";
  const { ownership } = issue;
  if (ownership.kind !== "task") return "unmerged";
  if (ownership.prState === "merged") return "shipped";
  return isStoppedTask(ownership) ? "stopped" : "unmerged";
}

function removalGroupOf(issue: WorktreeCleanupIssue): CleanupGroupId {
  return !isIssueSelectable(issue) ? "locked" : hasLocalWork(issue) ? "keep" : "inspect";
}

/** The groups that hold a case, in the order the card draws them. Cases keep the daemon's order. */
export function cleanupGroups(issues: readonly WorktreeCleanupIssue[], inspect: boolean): CleanupGroup[] {
  const groupOf = inspect ? shippedGroupOf : removalGroupOf;
  return (inspect ? SHIPPED_GROUPS : REMOVAL_GROUPS)
    .map((group) => ({ ...group, issues: issues.filter((issue) => groupOf(issue) === group.id) }))
    .filter((group) => group.issues.length > 0);
}

/** The size of a set of cases in words, or null when none of them has been measured. */
export function diskSize(issues: readonly WorktreeCleanupIssue[]): string | null {
  const known = issues.flatMap((issue) => (issue.diskBytes === null ? [] : [issue.diskBytes]));
  if (known.length === 0) return null;
  const total = formatBytes(known.reduce((sum, bytes) => sum + bytes, 0));
  return known.length < issues.length ? `at least ${total}` : total;
}
