import { basename } from "node:path";
import { isActiveTask, isTerminalTask } from "@shared/task-status.ts";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import type { LeftoverCheckoutView } from "@shared/worktrees.ts";
import {
  canSelectCleanupCase, emptyWorktreeCleanupAttention, holdingCleanupIssueId, isInboxCleanableTaskStatus, leftoverCleanupIssueId,
  registeredCleanupIssueId, slotCleanupIssueId, taskCleanupIssueId, unknownRepoCleanupIssueId,
  WORKTREE_CLEANUP_COMMIT_PREVIEW_LIMIT, WORKTREE_CLEANUP_FILE_PREVIEW_LIMIT, WORKTREE_CLEANUP_ISSUE_LIMIT,
  WORKTREE_CLEANUP_RISK_FLAGS, WORKTREE_CLEANUP_TARGET_KINDS,
  type CleanupCase, type SweepClass, type WorktreeBlockingFile, type WorktreeCleanupAttentionState, type WorktreeCleanupIssue,
  type WorktreeCleanupOwnership, type WorktreeCleanupRiskFlag, type WorktreeCleanupTargetKind, type WorktreeUnpushedCommit,
} from "@shared/worktree-automatic-cleanup.ts";
import {
  countHeldElsewhere, inspectEnvFiles, inspectIgnoredFiles, inspectUnpushedCommits, inspectWorktreeStatus, type WorktreeStatusPreview, type WorktreeUnpushedPreview,
} from "./cleanup-preview-facts.ts";
import type { StuckHoldingEntry } from "./holding.ts";
import type { WorktreeSlotRow } from "./store.ts";

/**
 * The operator's half of automatic worktree cleanup: every checkout the sweep left because only
 * the operator can resolve it, as one structured record each, rather than the counted reasons
 * the run summary keeps. `WorktreeSweep` owns the one copy and calls these; nothing here
 * removes, moves or writes anything.
 */

/** How long one preview Git command may take before the preview reads as nothing found. */
export const CLEANUP_PREVIEW_TIMEOUT_MS = 5_000;
/** How many flagged worktrees are previewed at once. */
const PREVIEW_CONCURRENCY = 4;

/** A record before its previews and derived flags are filled in. */
export interface CleanupIssueDraft {
  id: string;
  targetKind: WorktreeCleanupTargetKind;
  holdingState?: StuckHoldingEntry["state"];
  sweepClass: SweepClass;
  ownership: WorktreeCleanupOwnership;
  label: string;
  repoName: string | null;
  repoRoot: string | null;
  branch: string | null;
  path: string;
  slotOrdinal: number | null;
  diskBytes: number | null;
  reason: string;
  risks: WorktreeCleanupRiskFlag[];
  /** The checkouts to preview; more than one for a multi-repository task. */
  previews: Array<{ path: string; label: string }>;
}

export interface TaskPullRequest {
  prUrl: string | null;
  prNumber: number | null;
  prState: "open" | "merged" | "closed" | null;
}

export const NO_PULL_REQUEST: TaskPullRequest = { prUrl: null, prNumber: null, prState: null };

/** The read-only previews, injectable so a test can answer without Git. */
export interface CleanupPreviewReader {
  status: (path: string, includeIgnored?: boolean) => Promise<WorktreeStatusPreview>;
  unpushed: (path: string) => Promise<WorktreeUnpushedPreview>;
  envFiles?: (path: string, mainCheckout: string | null) => Promise<number | null>;
  ignored?: (path: string, mainCheckout: string | null, ignored: readonly string[]) => Promise<string[] | null>;
  heldElsewhere?: (path: string, mainCheckout: string | null,
    changes: NonNullable<WorktreeStatusPreview["changes"]>) => Promise<number>;
}

export const DEFAULT_CLEANUP_PREVIEW: CleanupPreviewReader = {
  status: (path, includeIgnored) => inspectWorktreeStatus(path, {
    limit: WORKTREE_CLEANUP_FILE_PREVIEW_LIMIT, timeoutMs: CLEANUP_PREVIEW_TIMEOUT_MS, includeIgnored,
  }),
  unpushed: (path) => inspectUnpushedCommits(path, {
    limit: WORKTREE_CLEANUP_COMMIT_PREVIEW_LIMIT, includeStat: false, timeoutMs: CLEANUP_PREVIEW_TIMEOUT_MS,
  }),
  envFiles: (path, mainCheckout) => inspectEnvFiles(path, mainCheckout, CLEANUP_PREVIEW_TIMEOUT_MS),
  ignored: (path, mainCheckout, ignored) => inspectIgnoredFiles(path, mainCheckout, ignored, CLEANUP_PREVIEW_TIMEOUT_MS),
  heldElsewhere: (path, mainCheckout, changes) => countHeldElsewhere(path, mainCheckout, changes, CLEANUP_PREVIEW_TIMEOUT_MS),
};

const LOCAL_CHANGES = /tracked change|untracked|uncommitted|hidden change|local work|local files|files no commit holds|dirty/i;
const UNPUSHED = /unpublished|not published|unpushed|local commit/i;

export function prNumberFromUrl(url: string | null): number | null {
  const match = url ? /\/pull\/(\d+)(?:[/?#]|$)/.exec(url) : null;
  const number = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function normalizePrState(state: string | null | undefined): TaskPullRequest["prState"] {
  return state === "open" || state === "merged" || state === "closed" ? state : null;
}

/** A task's own pull request when the caller knows it, else the first secondary repository's. */
export function taskPullRequest(task: Task, primary: TaskPullRequest | null): TaskPullRequest {
  if (primary?.prUrl) return primary;
  const secondary = task.extraRepos.find((entry) => entry.prUrl);
  return secondary
    ? { prUrl: secondary.prUrl, prNumber: prNumberFromUrl(secondary.prUrl), prState: normalizePrState(secondary.prState) }
    : primary ?? NO_PULL_REQUEST;
}

export function taskOwnership(task: Task, pr: TaskPullRequest): WorktreeCleanupOwnership {
  return {
    kind: "task", taskId: task.id, taskTitle: task.title.slice(0, 500), taskStatus: task.status,
    completed: task.status === "done", active: isActiveTask(task.status), terminal: isTerminalTask(task.status),
    sessionId: task.sessionId, prUrl: pr.prUrl, prNumber: pr.prNumber, prState: pr.prState,
  };
}

function repoName(root: string | null): string | null {
  return root ? basename(root) || null : null;
}

/** Every checkout a task holds, which a cleanup of `task:<id>` reclaims together. */
export function taskCheckouts(task: Task): Array<{ path: string; label: string }> {
  return taskRepoRefs(task).filter((ref) => ref.worktreePath)
    .map((ref) => ({ path: ref.worktreePath!, label: basename(ref.repoRoot) || ref.repoRoot }));
}

/** A task whose checkouts retention would not return for a reason only the operator can resolve. */
export function taskIssueDraft(task: Task, sweepClass: SweepClass, reason: string, pr: TaskPullRequest, diskBytes: number | null): CleanupIssueDraft {
  const checkouts = taskCheckouts(task);
  return {
    id: taskCleanupIssueId(task.id), targetKind: "task-checkout", sweepClass, ownership: taskOwnership(task, pr),
    label: task.title.slice(0, 500) || task.id, repoName: repoName(task.repoRoot), repoRoot: task.repoRoot, branch: task.branch,
    path: task.worktreePath ?? checkouts[0]?.path ?? "", slotOrdinal: null, diskBytes, reason, risks: reasonRisks(reason),
    previews: checkouts,
  };
}

/**
 * The task a slot is leased to, from its `<taskId>:<position>` owner key, or null when no task
 * holds it. The one parse of that key for the sweep, re-validation and the daemon's facts.
 */
export function slotOwnerTaskId(slot: Pick<WorktreeSlotRow, "activeOwnerKind" | "activeOwnerKey">): string | null {
  if (slot.activeOwnerKind !== "task" || !slot.activeOwnerKey) return null;
  const colon = slot.activeOwnerKey.lastIndexOf(":");
  return (colon >= 0 ? slot.activeOwnerKey.slice(0, colon) : slot.activeOwnerKey) || null;
}

/**
 * Whose checkout a slot's row is: the live lease's owner, or on a quarantined slot the finished
 * task that held it last. A Delete releases the lease before the files go, so a slot it fails on
 * is still that task's row.
 */
export function slotHolder(
  slot: Pick<WorktreeSlotRow, "state" | "activeLeaseId" | "activeOwnerKind" | "activeOwnerKey" |
    "lastReleasedOwnerKind" | "lastReleasedOwnerKey">,
  findTask: (taskId: string) => Task | undefined,
): Pick<WorktreeSlotRow, "activeOwnerKind" | "activeOwnerKey"> {
  if (slot.state !== "quarantined" || slot.activeLeaseId !== null) return slot;
  const last = { activeOwnerKind: slot.lastReleasedOwnerKind, activeOwnerKey: slot.lastReleasedOwnerKey };
  const task = findTask(slotOwnerTaskId(last) ?? "");
  return task && isTerminalTask(task.status) ? last : slot;
}

/** Why a pool slot needs the operator. */
export type SlotAttention =
  /** A quarantine Reconcile cannot clear: anything but a lease-free observation quarantine. */
  | { kind: "operator-quarantine" }
  /** Leased to a task that no longer exists. */
  | { kind: "orphaned-lease" };

/**
 * Whether a pool slot needs the operator, and why; null when it does not. One rule, so the sweep
 * that flags a slot and the re-validation that keeps or drops its record never disagree.
 */
export function slotNeedsOperator(
  slot: Pick<WorktreeSlotRow, "state" | "quarantineCategory" | "activeLeaseId" | "activeOwnerKind" | "activeOwnerKey">,
  taskExists: (taskId: string) => boolean,
): SlotAttention | null {
  if (slot.state === "quarantined") {
    return slot.quarantineCategory !== "observation" || slot.activeLeaseId !== null ? { kind: "operator-quarantine" } : null;
  }
  if (slot.state !== "leased" || slot.activeOwnerKind !== "task" || !slot.activeOwnerKey) return null;
  const owner = slotOwnerTaskId(slot);
  return owner === null || !taskExists(owner) ? { kind: "orphaned-lease" } : null;
}

/** Who a flagged slot belongs to: its task, a task that was deleted, or nobody. */
export function slotOwnership(ownerTaskId: string | null, task: Task | null, pr: TaskPullRequest): WorktreeCleanupOwnership {
  if (task) return taskOwnership(task, pr);
  return ownerTaskId ? { kind: "deleted-task", formerTaskId: ownerTaskId } : { kind: "unowned", origin: "worktrees" };
}

/**
 * Order records by target kind, keeping their order within a kind, and keep at most
 * `WORKTREE_CLEANUP_ISSUE_LIMIT`: task records first, the last leftovers and holding entries
 * cut. The one cap for drafts and for a sweep's projection.
 */
export function capIssues<T extends { targetKind: WorktreeCleanupTargetKind }>(items: readonly T[]): T[] {
  const order = (item: T) => WORKTREE_CLEANUP_TARGET_KINDS.indexOf(item.targetKind);
  return items.map((item, index) => ({ item, index }))
    .sort((a, b) => order(a.item) - order(b.item) || a.index - b.index)
    .slice(0, WORKTREE_CLEANUP_ISSUE_LIMIT)
    .map(({ item }) => item);
}

/** A pool slot in an operator quarantine, or leased to a task that is gone. */
export function slotIssueDraft(input: {
  slot: Pick<WorktreeSlotRow, "id" | "ordinal" | "path" | "activeOwnerKey">;
  ownerTaskId: string | null;
  task: Task | null;
  pr: TaskPullRequest;
  repoRoot: string | null;
  reason: string;
  risks: WorktreeCleanupRiskFlag[];
}): CleanupIssueDraft {
  const { slot, task } = input;
  const ownership = slotOwnership(input.ownerTaskId, task, input.pr);
  const root = input.repoRoot ?? task?.repoRoot ?? null;
  return {
    id: slotCleanupIssueId(slot.id), targetKind: "pool-slot", sweepClass: "pool-lease", ownership,
    label: task ? task.title.slice(0, 500) || task.id : `Pool slot ${slot.ordinal}`,
    repoName: repoName(root), repoRoot: root, branch: task?.branch ?? null, path: slot.path, slotOrdinal: slot.ordinal,
    diskBytes: null, reason: input.reason, risks: [...input.risks, ...reasonRisks(input.reason)],
    previews: [{ path: slot.path, label: repoName(root) ?? basename(slot.path) }],
  };
}

/** An ownerless leftover: plain, still registered with Git, or of a repository nothing knows. */
export function leftoverIssueDraft(
  entry: Pick<LeftoverCheckoutView, "id" | "root" | "name" | "path" | "repository" | "diskBytes">,
  targetKind: "leftover" | "registered-leftover" | "unknown-repository",
  sweepClass: SweepClass,
  reason: string,
): CleanupIssueDraft {
  const id = targetKind === "leftover" ? leftoverCleanupIssueId(entry.id)
    : targetKind === "registered-leftover" ? registeredCleanupIssueId(entry.id) : unknownRepoCleanupIssueId(entry.id);
  return {
    id, targetKind, sweepClass, ownership: { kind: "unowned", origin: entry.root === "check" ? "check-worktrees" : "worktrees" },
    label: entry.name, repoName: repoName(entry.repository), repoRoot: entry.repository, branch: null, path: entry.path,
    slotOrdinal: null, diskBytes: entry.diskBytes, reason,
    risks: [...(targetKind === "unknown-repository" ? ["unknown-repository" as const] : []), ...reasonRisks(reason)],
    previews: [{ path: entry.path, label: entry.name }],
  };
}

/** Why a stuck holding entry needs the operator, in the words the sweep already uses. */
export function holdingIssueReason(state: StuckHoldingEntry["state"]): string {
  return state === "purging"
    ? "Git could not remove a held checkout's registration, so it is kept with its files and purged again at the next sweep"
    : "a held checkout's move was interrupted and Git could not repair its registration; it is kept as it is and retried at each sweep";
}

export function holdingIssueDraft(entry: StuckHoldingEntry): CleanupIssueDraft {
  return {
    id: holdingCleanupIssueId(entry.id), targetKind: "holding-entry", holdingState: entry.state, sweepClass: entry.class,
    ownership: { kind: "unowned", origin: "holding" }, label: basename(entry.originalPath) || entry.id,
    repoName: repoName(entry.repoRoot), repoRoot: entry.repoRoot, branch: null, path: entry.originalPath, slotOrdinal: null,
    diskBytes: entry.bytes, reason: holdingIssueReason(entry.state), risks: ["holding-error"],
    previews: [{ path: entry.contentPath, label: basename(entry.originalPath) || entry.id }],
  };
}

function reasonRisks(reason: string): WorktreeCleanupRiskFlag[] {
  const risks: WorktreeCleanupRiskFlag[] = [];
  if (LOCAL_CHANGES.test(reason)) risks.push("local-changes");
  if (UNPUSHED.test(reason)) risks.push("unpushed-commits");
  return risks;
}

/** The flags that follow from who owns a record, recomputed whenever its owner changes. */
function ownershipRisks(ownership: WorktreeCleanupOwnership): WorktreeCleanupRiskFlag[] {
  if (ownership.kind === "deleted-task") return ["deleted-task"];
  if (ownership.kind !== "task") return [];
  if (!ownership.terminal) return ["active-task"];
  return ownership.completed ? [] : ["incomplete-task"];
}

const OWNERSHIP_RISKS = new Set<WorktreeCleanupRiskFlag>(["active-task", "incomplete-task", "deleted-task"]);

/** Recompute everything that follows from ownership and the previews: one rule for sweeps and re-validation. */
export function deriveIssueFlags(issue: Omit<WorktreeCleanupIssue, "cleanable" | "defaultSelected"> & Partial<WorktreeCleanupIssue>): WorktreeCleanupIssue {
  const { ownership } = issue;
  const cleanable = ownership.kind !== "task" || isInboxCleanableTaskStatus(ownership.taskStatus);
  const risks = new Set<WorktreeCleanupRiskFlag>(issue.risks.filter((risk) => !OWNERSHIP_RISKS.has(risk)));
  for (const risk of ownershipRisks(ownership)) risks.add(risk);
  if (issue.blockingFilesTotal > 0) risks.add("local-changes");
  if (issue.unpushedCommitsTotal > 0) risks.add("unpushed-commits");
  return {
    ...issue,
    risks: WORKTREE_CLEANUP_RISK_FLAGS.filter((risk) => risks.has(risk)),
    cleanable,
    defaultSelected: cleanable && ownership.kind === "task" && ownership.completed,
  };
}

/**
 * Fill in each draft's bounded previews and derived flags. The first draft for an id wins, the
 * result is capped at `WORKTREE_CLEANUP_ISSUE_LIMIT`, and an id already flagged keeps the time
 * it was first seen (and its size, until a new one is measured).
 */
export async function finishIssues(
  drafts: readonly CleanupIssueDraft[], prior: readonly WorktreeCleanupIssue[], now: number,
  preview: CleanupPreviewReader = DEFAULT_CLEANUP_PREVIEW,
  recovery?: ReadonlyMap<string, CleanupCase>,
): Promise<WorktreeCleanupIssue[]> {
  const before = new Map(prior.map((issue) => [issue.id, issue]));
  const unique: CleanupIssueDraft[] = [];
  const seen = new Set<string>();
  for (const draft of drafts) {
    if (seen.has(draft.id)) continue;
    seen.add(draft.id);
    unique.push(draft);
  }
  return mapLimit(recovery ? unique : capIssues(unique), PREVIEW_CONCURRENCY, async (draft) => {
    const entry = recovery?.get(draft.id);
    const { files, filesTotal, commits, commitsTotal, known, ignoredPaths, ignoredOnlyHere, envFiles, branch, held, localElsewhere } =
      await previewDraft(draft, preview, !!entry?.checkout);
    const info = entry && { ...entry, previewKnown: known };
    if (info?.checkout) {
      info.checkout = { ...info.checkout, ...(ignoredPaths && { ignoredPaths }), ...(envFiles !== 0 && { envFiles }),
        ...(held && { commitsOnBranch: true as const }), ...(localElsewhere > 0 && { localElsewhere }),
        ...(ignoredOnlyHere === null ? { ignoredOnlyHere }
          : ignoredOnlyHere[0] && { ignoredOnlyHere: { path: ignoredOnlyHere[0].slice(0, 1024), count: ignoredOnlyHere.length } }) };
    }
    const earlier = before.get(draft.id);
    return deriveIssueFlags({
      ...(info && { recovery: info }),
      id: draft.id, targetKind: draft.targetKind, sweepClass: draft.sweepClass, ownership: draft.ownership, label: draft.label,
      repoName: draft.repoName, repoRoot: draft.repoRoot,
      // The recovery card promises what a delete keeps, so it names the branch HEAD is on, not the recorded one.
      branch: entry && branch !== undefined ? branch : draft.branch, path: draft.path, slotOrdinal: draft.slotOrdinal,
      checkoutCount: Math.max(draft.previews.length, draft.path ? 1 : 0),
      diskBytes: draft.diskBytes ?? earlier?.diskBytes ?? null,
      reason: draft.reason, risks: draft.risks,
      blockingFiles: files, blockingFilesTotal: filesTotal, unpushedCommits: commits, unpushedCommitsTotal: commitsTotal,
      detectedAt: earlier?.detectedAt ?? now,
    });
  });
}

/** `deletable` asks for what Delete would lose beyond the files Git lists. */
async function previewDraft(draft: CleanupIssueDraft, preview: CleanupPreviewReader, deletable: boolean): Promise<{
  known: boolean; files: WorktreeBlockingFile[]; filesTotal: number; commits: WorktreeUnpushedCommit[]; commitsTotal: number;
  ignoredPaths?: string[]; ignoredOnlyHere: string[] | null; envFiles: number | null; branch?: string | null; held?: true;
  localElsewhere: number;
}> {
  let ignoredPaths: string[] | undefined;
  let localElsewhere = 0;
  let envFiles: number | null = 0;
  let ignoredOnlyHere: string[] | null = [];
  let branch: string | null | undefined;
  let held: true | undefined;
  const files: WorktreeBlockingFile[] = [];
  const commits: WorktreeUnpushedCommit[] = [];
  let known = draft.previews.length > 0;
  let filesTotal = 0;
  let commitsTotal = 0;
  // A multi-repository task names which checkout each file is in; one checkout needs no prefix.
  const prefixed = draft.previews.length > 1;
  for (const target of draft.previews) {
    const [status, unpushed] = await Promise.all([
      preview.status(target.path, deletable).catch(() => null),
      preview.unpushed(target.path).catch(() => null),
    ]);
    if (!status || status.source !== "git" || !unpushed || unpushed.unavailable) known = false;
    if (status) {
      if (deletable) {
        ignoredPaths = status.ignoredPaths;
        // Only one checkout has one main checkout to compare it with.
        if (!prefixed && status.source === "git" && preview.heldElsewhere) {
          localElsewhere = await preview.heldElsewhere(target.path, draft.repoRoot, status.changes ?? []).catch(() => 0);
        }
        if (status.source === "git" && preview.envFiles) {
          const found = await preview.envFiles(target.path, draft.repoRoot).catch(() => null);
          envFiles = envFiles === null || found === null ? null : envFiles + found;
        }
        if (status.source === "git" && preview.ignored) {
          const found = await preview.ignored(target.path, draft.repoRoot, status.ignored ?? []).catch(() => null);
          ignoredOnlyHere = ignoredOnlyHere === null || found === null ? null
            : [...ignoredOnlyHere, ...found.map(path => prefixed ? `${target.label}/${path}` : path)];
        }
      }
      filesTotal += status.total;
      for (const file of status.files) {
        if (files.length >= WORKTREE_CLEANUP_FILE_PREVIEW_LIMIT) break;
        files.push({ ...file, path: (prefixed ? `${target.label}/${file.path}` : file.path).slice(0, 1024) });
      }
    }
    if (unpushed) {
      if (!prefixed) ({ branch, held } = unpushed);
      commitsTotal += unpushed.total;
      for (const commit of unpushed.commits) {
        if (commits.length >= WORKTREE_CLEANUP_COMMIT_PREVIEW_LIMIT) break;
        commits.push({ sha: commit.sha, subject: commit.subject });
      }
    }
  }
  return { files, filesTotal, commits, commitsTotal, known, ignoredPaths, ignoredOnlyHere, envFiles, branch, held, localElsewhere };
}

export async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index]!);
    }
  }));
  return out;
}

/** The saved selection, kept to the records that are still flagged and selectable. */
export function survivingSelection(saved: readonly string[] | null, issues: readonly WorktreeCleanupIssue[]): string[] | null {
  if (saved === null) return null;
  const selectable = new Set(issues
    .filter(issue => issue.recovery ? canSelectCleanupCase(issue.recovery) : issue.cleanable)
    .map(issue => issue.id));
  return saved.filter(id => selectable.has(id));
}

/**
 * Put a new set of records into the attention state. When nothing is flagged any more, the
 * stretch is over: its questions, answers and saved selection go with it. While anything is
 * still flagged, a pending question stays pending and the saved selection keeps only what is
 * still there and selectable.
 */
export function withIssues(
  state: WorktreeCleanupAttentionState, issues: WorktreeCleanupIssue[], lastSweepAt: number | null = state.lastSweepAt,
): WorktreeCleanupAttentionState {
  if (issues.length === 0) return { ...emptyWorktreeCleanupAttention(), resurfaceRevision: state.resurfaceRevision, lastSweepAt };
  return { ...state, issues, savedSelectedIds: survivingSelection(state.savedSelectedIds, issues), lastSweepAt };
}

/** Key-order-free form of a JSON value: a parsed copy and a freshly built one compare equal. */
function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const field = (value as Record<string, unknown>)[key];
    if (field !== undefined) out[key] = canonicalJson(field);
  }
  return out;
}

/** Whether two states hold the same content, whatever order their keys were built in. */
export function sameAttention(a: WorktreeCleanupAttentionState, b: WorktreeCleanupAttentionState): boolean {
  return JSON.stringify(canonicalJson(a)) === JSON.stringify(canonicalJson(b));
}

/**
 * Whether a dashboard would see a difference. `lastSweepAt` moves on every sweep, so it is
 * stored but never on its own a reason to broadcast: an open dashboard keeps the time of the
 * last change, and the next snapshot carries the current one.
 */
export function attentionMoved(a: WorktreeCleanupAttentionState, b: WorktreeCleanupAttentionState): boolean {
  return !sameAttention({ ...a, lastSweepAt: null }, { ...b, lastSweepAt: null });
}
