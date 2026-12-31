import type { WorktreeCleanupIssue } from "@shared/worktree-automatic-cleanup.ts";
import type { NativeWorktreeSlotView, WorktreeOperationView, WorktreeOwnerView, WorktreeRepositoryView } from "@shared/worktrees.ts";

/**
 * How Settings > Worktrees' split view groups a worktree. Everything it says is derived from the
 * daemon's observation; nothing here decides what may be deleted. The preview does that.
 */
export type WorktreeGroup =
  /** Someone holds it: a task, a check, a person or a moment of maintenance. */
  | "used"
  /** Free, and nothing in it would be lost. */
  | "safe"
  /** Free, but it holds changes or commits, or something about it is unproven. */
  | "work"
  /** Held back from reuse until a person decides. */
  | "attention"
  /** Held back from reuse, and Mission Control settles it by itself. */
  | "hold"
  /** Being created, cleaned or removed. */
  | "moving";

export type WorktreeTone = "working" | "ready" | "attention" | "danger" | "neutral";

export interface WorktreeStatus {
  group: WorktreeGroup;
  /** The status column: a few plain words. */
  label: string;
  tone: WorktreeTone;
  /** What is in it, or who holds it. */
  what: string;
  /** The second line: what happens next, or why. */
  note: string | null;
}

const PENDING_LABELS: Partial<Record<WorktreeOperationView["request"]["action"], [queued: string, running: string]>> = {
  recover: ["Waiting to be checked", "Being checked"],
  reconcile: ["Waiting to be rechecked", "Being rechecked"],
  rebuildLayer: ["Waiting to clear", "Clearing"],
};

/** Only the operation's removal set is deleted. A task's other worktrees are freed along with it. */
function pendingLabel(slot: NativeWorktreeSlotView, operation: WorktreeOperationView): string {
  const [queued, running] = PENDING_LABELS[operation.request.action]
    ?? (operation.removals.some((target) => target.id === slot.id)
      ? ["Waiting to be deleted", "Being deleted"]
      : ["Waiting to be freed", "Being freed"]);
  return operation.state === "running" ? running : queued;
}

/** A worktree automatic cleanup left for a person, by worktree id. */
export type LeftForPerson = ReadonlyMap<string, { reason: string; note: string }>;

/**
 * The worktrees the last cleanup left for a person. A held one is matched by the task it was left
 * for as well as its path, so a worktree another task has since taken is never blamed for it.
 */
export function leftForPerson(repositories: readonly WorktreeRepositoryView[], issues: readonly WorktreeCleanupIssue[]): LeftForPerson {
  const left = new Map<string, { reason: string; note: string }>();
  for (const { sweepClass, ownership, path, reason } of issues) {
    if (sweepClass !== "pool-lease") continue;
    if (ownership.kind === "task" && ownership.taskStatus === "hibernated") continue;
    const taskId = ownership.kind === "task" ? ownership.taskId : ownership.kind === "deleted-task" ? ownership.formerTaskId : null;
    for (const slot of repositories.flatMap((repo) => repo.slots)) {
      const holds = slot.owner?.kind === "task" && slot.owner.key.replace(/:\d+$/, "") === taskId;
      if (slot.state === "leased" ? !holds : slot.state !== "quarantined" || slot.path !== path) continue;
      left.set(slot.id, { reason, note: ownership.kind === "deleted-task"
        ? "Its task no longer exists. Kept until you free or delete it"
        : `Automatic cleanup left it: ${reason}` });
    }
  }
  return left;
}

function plural(count: number, noun: string, many = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : many}`;
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? plural(hours, "hour") : plural(Math.floor(hours / 24), "day");
}

function dayOf(at: number): string {
  return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** Whether the task holding this worktree has ended and is only keeping it for a while. */
export function heldByFinishedTask(slot: Pick<NativeWorktreeSlotView, "owner">): boolean {
  return slot.owner?.kind === "task" && slot.owner.cleanupDueAt != null;
}

/** Whether the task holding this worktree is hibernated and kept for resume. */
export function heldByHibernatedTask(slot: Pick<NativeWorktreeSlotView, "owner">): boolean {
  return slot.owner?.kind === "task" && slot.owner.hibernated === true;
}

/** Whether a delete or a free of this worktree would stop a task that is still running. */
export function stopsRunningTask(slot: Pick<NativeWorktreeSlotView, "owner">): boolean {
  return slot.owner?.kind === "task" && !heldByFinishedTask(slot) && !heldByHibernatedTask(slot);
}

/** Who holds it. The daemon names a worktree taken by hand after its lease, which means nothing to a reader. */
export function ownerWords(owner: WorktreeOwnerView): string {
  return owner.kind === "manual" ? `Taken by hand (${owner.key.slice(0, 8)})` : owner.label;
}

function usedStatus(slot: NativeWorktreeSlotView): WorktreeStatus {
  const base = { group: "used" as const, label: "In use", tone: "working" as const };
  const since = slot.leaseAgeMs === null ? "" : `, held for ${duration(slot.leaseAgeMs)}`;
  const owner = slot.owner;
  if (!owner) return { ...base, what: "Held, but its owner is not known", note: null };
  if (owner.kind === "warm") return { ...base, what: "Held for a moment by maintenance", note: "Freed as soon as that ends" };
  if (owner.kind === "check") return { ...base, what: owner.label, note: `Check${since}` };
  if (owner.kind === "manual") return { ...base, what: ownerWords(owner), note: slot.leaseAgeMs === null ? "Kept until it is released" : `Held for ${duration(slot.leaseAgeMs)}. Kept until it is released` };
  if (owner.hibernated) {
    return {
      group: "used",
      label: "Hibernated",
      tone: "neutral",
      what: owner.label,
      note: "Hibernated task. Kept until resumed, cancelled, or deleted",
    };
  }
  return owner.cleanupDueAt != null
    ? { ...base, what: owner.label, note: `Finished task. Freed automatically from ${dayOf(owner.cleanupDueAt)}` }
    : { ...base, what: owner.label, note: `Task${since}` };
}

/** What a free worktree still holds, in the order a person cares about it. Null when nothing. */
function heldWork(slot: NativeWorktreeSlotView): string | null {
  const unmerged = slot.defaultRelation === "unmerged";
  if (slot.dirty) return unmerged ? "Uncommitted files and unmerged commits" : "Uncommitted files";
  return unmerged ? "Commits that are not merged yet" : null;
}

function freeStatus(slot: NativeWorktreeSlotView): WorktreeStatus {
  const work = heldWork(slot);
  const kept = "Kept until you delete it";
  if (work) return { group: "work", label: "Unused, has work", tone: "attention", what: work, note: kept };
  if (slot.processes.count !== null && slot.processes.count > 0) {
    return { group: "work", label: "Unused, open", tone: "attention",
      what: `${plural(slot.processes.count, "program is", "programs are")} still running in it`, note: kept };
  }
  if (slot.dirty === null || slot.defaultRelation === "unknown" || slot.processes.state === "unknown") {
    return { group: "work", label: "Unused, unchecked", tone: "attention",
      what: "Could not check it for unsaved work", note: kept };
  }
  return { group: "safe", label: "Unused", tone: "ready", what: "Nothing unsaved or unmerged", note: "Ready for the next task" };
}

function heldBackStatus(slot: NativeWorktreeSlotView): WorktreeStatus {
  const reason = slot.quarantineReason;
  if (slot.orphaned) {
    return { group: "attention", label: "Needs attention", tone: "danger", what: "Git no longer recognizes this folder",
      note: "It cannot be reused, only deleted" };
  }
  if (slot.heldReason) {
    return { group: "hold", label: "On hold", tone: "attention", what: "Waiting for its task's work to be archived",
      note: "Retried automatically" };
  }
  const settles = slot.quarantineRecoverable
    ? "Checked again automatically"
    : slot.rebuildOutlook === "rebuild" ? "Rebuilt automatically in the background"
      : slot.rebuildOutlook === "task" ? "Rebuilt once its task ends and its work is archived"
        : null;
  return settles
    ? { group: "hold", label: "On hold", tone: "attention", what: reason ?? "Could not confirm it is free", note: settles }
    : { group: "attention", label: "Needs attention", tone: "danger", what: reason ?? "Could not confirm it is free",
        note: "Not reused until you decide" };
}

export function worktreeStatus(
  slot: NativeWorktreeSlotView, pending: WorktreeOperationView | null = null, left: LeftForPerson = new Map(),
): WorktreeStatus {
  const waiting = left.get(slot.id);
  const observed: WorktreeStatus = slot.state === "leased"
    ? waiting ? { ...usedStatus(slot), group: "attention", label: "Needs attention", tone: "danger", note: waiting.note } : usedStatus(slot)
    : slot.state === "available" ? freeStatus(slot)
      : slot.state === "quarantined" ? heldBackStatus(slot)
        : { group: "moving", tone: "neutral", note: null, what: "Mission Control is working on it",
            label: slot.state === "provisioning" ? "Being created" : slot.state === "returning" ? "Being freed" : "Being removed" };
  if (!pending) return observed;
  return { ...observed, group: "moving", tone: "neutral", label: pendingLabel(slot, pending) };
}

export interface RepositorySummary {
  repo: WorktreeRepositoryView;
  used: number;
  /** Free worktrees, with or without work in them. */
  unused: number;
  attention: number;
  hold: number;
  moving: number;
  /** Free worktrees the inventory shows as safe to delete. The preview decides the exact set. */
  safe: number;
  /** Extra worktrees over the limit that look safe to delete now. */
  safeOver: number;
  /** Worktrees the limit counts. One held back from reuse is not counted. */
  counted: number;
  over: number;
  needsAttention: boolean;
  /** Why cleanup left each worktree that needs a person. */
  left: LeftForPerson;
}

export function summarizeRepository(
  repo: WorktreeRepositoryView,
  pendingBySlot: ReadonlyMap<string, WorktreeOperationView> = new Map(),
  left: LeftForPerson = new Map(),
): RepositorySummary {
  const groups: Record<WorktreeGroup, number> = { used: 0, safe: 0, work: 0, attention: 0, hold: 0, moving: 0 };
  const safeSlots = new Set<string>();
  for (const slot of repo.slots) {
    const { group } = worktreeStatus(slot, pendingBySlot.get(slot.id) ?? null, left);
    groups[group] += 1;
    if (group === "safe") safeSlots.add(slot.id);
  }
  // The daemon's own rule: the extras are the highest-numbered worktrees the limit counts.
  const over = repo.counts.overCapacity;
  const extras = repo.slots.filter((slot) => slot.state !== "quarantined")
    .sort((a, b) => b.ordinal - a.ordinal).slice(0, over);
  return {
    repo,
    used: groups.used,
    unused: groups.safe + groups.work,
    attention: groups.attention,
    hold: groups.hold,
    moving: groups.moving,
    safe: safeSlots.size,
    safeOver: extras.filter((slot) => safeSlots.has(slot.id)).length,
    counted: repo.counts.total - repo.counts.quarantined,
    over,
    left,
    needsAttention: groups.attention > 0 || over > 0 || repo.status === "unavailable" || repo.reconciliationError !== null,
  };
}

export const REPOSITORY_FILTERS = ["all", "safe", "attention"] as const;
export type RepositoryFilter = (typeof REPOSITORY_FILTERS)[number];

export function matchesFilter(summary: RepositorySummary, filter: RepositoryFilter): boolean {
  return filter === "all" || (filter === "safe" ? summary.safe > 0 : summary.needsAttention);
}

/** Every typed word must appear in the repository's name or path, in any order. */
export function matchesSearch(summary: RepositorySummary, query: string): boolean {
  const text = `${summary.repo.name} ${summary.repo.root}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** What needs a decision first, then by name. */
export function sortRepositories(summaries: readonly RepositorySummary[]): RepositorySummary[] {
  return [...summaries].sort((a, b) =>
    Number(b.needsAttention) - Number(a.needsAttention)
    || a.repo.name.localeCompare(b.repo.name) || a.repo.root.localeCompare(b.repo.root));
}

const GROUP_ORDER: Record<WorktreeGroup, number> = { attention: 0, hold: 1, work: 2, safe: 3, moving: 4, used: 5 };

/** Worktrees a person can act on come before those in use, then by number. A cleanup does not move its row. */
export function sortWorktrees(slots: readonly NativeWorktreeSlotView[], left: LeftForPerson = new Map()): NativeWorktreeSlotView[] {
  const order = (slot: NativeWorktreeSlotView) => GROUP_ORDER[worktreeStatus(slot, null, left).group];
  return [...slots].sort((a, b) =>
    order(a) - order(b) || a.ordinal - b.ordinal);
}

/** The counts in words, for the line under a meter and for its label. Zeroes are left out. */
export function countParts(summary: RepositorySummary): Array<{ key: string; count: number; words: string; danger?: boolean }> {
  return [
    { key: "used", count: summary.used, words: "in use" },
    { key: "unused", count: summary.unused, words: "unused" },
    { key: "attention", count: summary.attention, words: summary.attention === 1 ? "needs attention" : "need attention", danger: true },
    { key: "hold", count: summary.hold, words: "on hold" },
    { key: "moving", count: summary.moving, words: "changing" },
  ].filter((part) => part.count > 0);
}

export const WORKTREE_TABS = ["repositories", "cleanup", "settings"] as const;
export type WorktreeTab = (typeof WORKTREE_TABS)[number];

/** Where the Inbox and Storage send someone who wants to see what cleanup did and left. */
export const WORKTREE_CLEANUP_ANCHOR = "worktrees/cleanup";

const TAB_ANCHORS: Record<string, WorktreeTab> = {
  "worktrees/native-pools": "repositories",
  [WORKTREE_CLEANUP_ANCHOR]: "cleanup",
  "worktrees/leftovers": "cleanup",
  "worktrees/policy": "settings",
  "worktrees/retention": "settings",
  "worktrees/automatic-cleanup": "settings",
  "worktrees/recovery-diffs": "settings",
};

/** The tab that draws a deep link's control. Null for another page's anchor. */
export function worktreeTabForAnchor(anchor: string): WorktreeTab | null {
  return TAB_ANCHORS[anchor] ?? null;
}
