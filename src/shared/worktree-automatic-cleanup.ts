import { z } from "zod";
import { isTerminalTask } from "./task-status.ts";
import { TASK_STATUSES, type TaskStatus } from "./types.ts";

/**
 * Automatic worktree cleanup (`automatic-worktree-cleanup`): the background sweep that runs on
 * the retention schedule and when a task ends, over four classes of checkout. Browser-safe: the
 * daemon's sweep and the Settings > Worktrees panel share these shapes.
 *
 * See `docs/worktrees-and-checks.md#automatic-worktree-cleanup`.
 */

/** Sweep modes act, report what would happen, or skip the sweep. */
export const AUTOMATIC_CLEANUP_MODES = ["on", "dry-run", "off"] as const;
export type AutomaticCleanupMode = (typeof AUTOMATIC_CLEANUP_MODES)[number];

/** How long a removed leftover stays restorable in the holding area before it is purged. */
export const CLEANUP_HOLD_DEFAULT_DAYS = 3;
export const CLEANUP_HOLD_MIN_DAYS = 1;
export const CLEANUP_HOLD_MAX_DAYS = 30;

const HoldDaysSchema = z.number().int().min(CLEANUP_HOLD_MIN_DAYS).max(CLEANUP_HOLD_MAX_DAYS);

export const AutomaticCleanupConfigSchema = z
  .object({
    mode: z.enum(AUTOMATIC_CLEANUP_MODES).default("on"),
    holdDays: HoldDaysSchema.default(CLEANUP_HOLD_DEFAULT_DAYS),
    /** Holds retention returns in every sweep mode. A legacy null leaves returns enabled. */
    pauseRetention: z.boolean().nullable().default(false),
  })
  .strict();
export type AutomaticCleanupConfig = z.infer<typeof AutomaticCleanupConfigSchema>;

export const StoredAutomaticCleanupConfigSchema = AutomaticCleanupConfigSchema.extend({
  /** Distinguishes an explicit On-mode pause from a legacy Yes answer. */
  pauseRetentionInOnMode: z.literal(true).optional(),
});

export const AutomaticCleanupPatchSchema = z
  .object({
    mode: z.enum(AUTOMATIC_CLEANUP_MODES).optional(),
    holdDays: HoldDaysSchema.optional(),
    pauseRetention: z.boolean().nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "automatic cleanup patch must change at least one field");

export function normalizeAutomaticCleanup(value: unknown): AutomaticCleanupConfig {
  const parsed = StoredAutomaticCleanupConfigSchema.safeParse(value ?? {});
  if (!parsed.success) return AutomaticCleanupConfigSchema.parse({});
  const { pauseRetentionInOnMode, ...config } = parsed.data;
  if (config.mode === "on" && config.pauseRetention === true && !pauseRetentionInOnMode) {
    config.pauseRetention = false;
  }
  return config;
}

/**
 * The four classes, in the order the sweep visits them:
 *  - `task-checkout`: a finished task's checkout past its retention window (task worktree retention);
 *  - `pool-lease`: a pool slot whose lease outlived its owner;
 *  - `check-residue`: check worktrees and registrations a finished check left behind;
 *  - `leftover`: task-root folders, dead registrations and empty pool folders nothing references.
 */
export const SWEEP_CLASSES = ["task-checkout", "pool-lease", "check-residue", "leftover"] as const;
export type SweepClass = (typeof SWEEP_CLASSES)[number];

export const SWEEP_CLASS_LABELS: Record<SweepClass, string> = {
  "task-checkout": "Finished task checkouts",
  "pool-lease": "Pool slot leases",
  "check-residue": "Check worktrees",
  leftover: "Leftover folders and registrations",
};

export const SWEEP_TRIGGERS = ["schedule", "task-end", "manual"] as const;
export type SweepTrigger = (typeof SWEEP_TRIGGERS)[number];

const Count = z.number().int().min(0);
const Bytes = z.number().int().min(0);

export const SweepTallySchema = z.object({ count: Count, bytes: Bytes }).strict();
export type SweepTally = z.infer<typeof SweepTallySchema>;

/** Every checkout the sweep left alone, grouped by class and by the bounded reason it gave. */
export const SweepSkipSchema = z
  .object({
    class: z.enum(SWEEP_CLASSES),
    reason: z.string().max(200),
    count: Count,
    /** True when only the operator can resolve it (a dirty tree, a state quarantine). */
    needsOperator: z.boolean(),
  })
  .strict();
export type SweepSkip = z.infer<typeof SweepSkipSchema>;

const classTally = () => z.object(Object.fromEntries(SWEEP_CLASSES.map((c) => [c, SweepTallySchema])) as
  Record<SweepClass, typeof SweepTallySchema>).strict();

export const SweepSummarySchema = z
  .object({
    startedAt: z.number().int(),
    finishedAt: z.number().int(),
    trigger: z.enum(SWEEP_TRIGGERS),
    mode: z.enum(["on", "dry-run"]),
    /** What was returned, removed or moved to the holding area, by class. In Dry run, what would have been. */
    reclaimed: classTally(),
    /**
     * What was purged this sweep, and the bytes it gave back: held leftovers and, with
     * `worktree-evidence-cleanup` on, expired copies of ignored files. In Dry run, what would be.
     */
    purged: SweepTallySchema,
    skipped: z.array(SweepSkipSchema).max(64),
    quarantined: z.object({ total: Count, needsOperator: Count }).strict(),
    /** Bounded and path-free. */
    errors: z.array(z.string().max(200)).max(16),
  })
  .strict();
export type SweepSummary = z.infer<typeof SweepSummarySchema>;

/**
 * One finished sweep as the daily figure counts it: when it ended and, in On, what it did. The
 * daily figure is read from these rather than from the kept run summaries: a sweep after every
 * task end can run far more often than the summaries keep, and a day's totals must not shrink
 * because the detail rolled over. Each keeps its own end time, so the window is exactly the
 * last 24 hours, to the millisecond.
 */
export const SweepRecordSchema = z
  .object({
    /** When the sweep finished. */
    at: z.number().int().nonnegative(),
    /** Sweeps this record stands for: 1, unless the limit below folded older ones into it. */
    sweeps: Count,
    reclaimed: SweepTallySchema,
    purged: SweepTallySchema,
  })
  .strict();
export type SweepRecord = z.infer<typeof SweepRecordSchema>;

/**
 * The most sweep records kept. A sweep takes seconds at the least (each removal re-runs the
 * process scan), and task ends share one sweep a minute, so a real day stays far below this.
 * Past it, the oldest record is folded into the next, keeping the later end time: the figure
 * then may count one sweep that just left the window, and never drops one still inside it.
 */
export const SWEEP_RECORD_LIMIT = 4096;

/**
 * A path the operator restored from the holding area. Restoring is the operator overruling a
 * removal, so the sweep never takes that path again: it is left for them, and listed as skipped.
 * Recorded before the move back, so a stop part-way cannot leave a restored checkout unprotected.
 */
export const RestoredPathSchema = z
  .object({
    path: z.string().min(1).max(4096),
    /** When the restore was asked for. A record whose path is gone is dropped once it is old. */
    at: z.number().int().nonnegative(),
  })
  .strict();
export type RestoredPath = z.infer<typeof RestoredPathSchema>;

/** The most restored paths kept; past it the oldest go first. */
export const RESTORED_PATH_LIMIT = 1000;

/** Why the sweep leaves a restored path alone. */
export const RESTORED_BY_OPERATOR = "you restored it from the holding area, so automatic cleanup leaves it for you; remove it in Leftover checkouts when you are done";

// ---- the operator's attention ---------------------------------------------------------------
//
// Every checkout the sweep left alone because only the operator can resolve it, one record per
// thing the operator can act on, kept live between sweeps. The daemon's `WorktreeSweep` owns the
// one copy; the registry reads it into the SSE snapshot and broadcasts each change as
// `worktree_cleanup_changed`. See `docs/worktrees-and-checks.md#operator-attention`.

/** What one flagged record names, and so which owner a cleanup of it goes through. */
export const WORKTREE_CLEANUP_TARGET_KINDS = [
  /** A finished (or not) task's checkouts that task worktree retention refused to return. */
  "task-checkout",
  /** A pool slot in an operator quarantine, or leased to a task that no longer exists. */
  "pool-slot",
  /** An ownerless folder with files no commit holds. */
  "leftover",
  /** An ownerless checkout Git still registers, refused by its proofs (local work, a lock). */
  "registered-leftover",
  /** An orphaned folder whose repository Mission Control does not know. */
  "unknown-repository",
  /** A holding-area entry stuck mid-move, mid-restore or mid-purge. */
  "holding-entry",
] as const;
export type WorktreeCleanupTargetKind = (typeof WORKTREE_CLEANUP_TARGET_KINDS)[number];

/** Bounded, deterministic flags the card colours rows by. Never free text. */
export const WORKTREE_CLEANUP_RISK_FLAGS = [
  "local-changes",
  "unpushed-commits",
  "incomplete-task",
  "active-task",
  "deleted-task",
  "quarantined",
  "unknown-repository",
  "holding-error",
] as const;
export type WorktreeCleanupRiskFlag = (typeof WORKTREE_CLEANUP_RISK_FLAGS)[number];

/** The id prefix of each target kind. Persisted and consumed by later phases: append-only. */
export const WORKTREE_CLEANUP_ISSUE_PREFIX = {
  "task-checkout": "task",
  "pool-slot": "slot",
  leftover: "leftover",
  "registered-leftover": "registered",
  "unknown-repository": "unknown",
  "holding-entry": "holding",
} as const satisfies Record<WorktreeCleanupTargetKind, string>;

/** `task:<taskId>`: every checkout of one task, reclaimed together. */
export const taskCleanupIssueId = (taskId: string): string => `task:${taskId}`;
/** `slot:<slotId>`. */
export const slotCleanupIssueId = (slotId: string): string => `slot:${slotId}`;
/** `leftover:<root>/<name>`, the Leftover checkouts id behind the prefix. */
export const leftoverCleanupIssueId = (leftoverId: string): string => `leftover:${leftoverId}`;
/** `registered:<root>/<name>`. */
export const registeredCleanupIssueId = (leftoverId: string): string => `registered:${leftoverId}`;
/** `unknown:<root>/<name>`. */
export const unknownRepoCleanupIssueId = (leftoverId: string): string => `unknown:${leftoverId}`;
/** `holding:<holdingId>`. */
export const holdingCleanupIssueId = (holdingId: string): string => `holding:${holdingId}`;

/** Split an issue id back into its target kind and the owner's own id, or null if it names none. */
export function parseCleanupIssueId(id: string): { targetKind: WorktreeCleanupTargetKind; key: string } | null {
  const colon = id.indexOf(":");
  if (colon <= 0 || colon === id.length - 1) return null;
  const prefix = id.slice(0, colon);
  const targetKind = WORKTREE_CLEANUP_TARGET_KINDS.find((kind) => WORKTREE_CLEANUP_ISSUE_PREFIX[kind] === prefix);
  return targetKind ? { targetKind, key: id.slice(colon + 1) } : null;
}

/**
 * Whether the Inbox may clean up a worktree whose owning task has this status. One predicate
 * for the server's guard and the card's checkbox: only a task with no further lifecycle
 * (`done`, `failed`, `cancelled`) is cleanable; `running`, `dispatching`, `hibernated` and
 * `backlog` never are.
 */
export function isInboxCleanableTaskStatus(status: TaskStatus): boolean {
  return isTerminalTask(status);
}

/** Bounds the projection holds to, so a state blob and an SSE frame stay small. */
export const WORKTREE_CLEANUP_ISSUE_LIMIT = 128;
export const WORKTREE_CLEANUP_HISTORY_PAGE_SIZE = 10;
export const WORKTREE_CLEANUP_FILE_PREVIEW_LIMIT = 10;
export const WORKTREE_CLEANUP_COMMIT_PREVIEW_LIMIT = 5;
export const WORKTREE_CLEANUP_QA_HISTORY_LIMIT = 5;
export const WORKTREE_CLEANUP_REASON_LIMIT = 200;
export const WORKTREE_CLEANUP_COMMIT_SUBJECT_LIMIT = 120;

const IssueKey = z.string().min(1).max(256);
const When = z.number().int().nonnegative();

const TaskStatusSchema = z.enum(TASK_STATUSES);

export const WorktreeCleanupOwnershipSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("task"),
    taskId: z.string().min(1).max(256),
    taskTitle: z.string().max(500),
    taskStatus: TaskStatusSchema,
    /** True strictly when `taskStatus` is `done`. */
    completed: z.boolean(),
    /** `isActiveTask(taskStatus)`: an agent is executing it. */
    active: z.boolean(),
    /** `isTerminalTask(taskStatus)`. */
    terminal: z.boolean(),
    sessionId: z.string().max(256).nullable(),
    prUrl: z.string().max(2048).nullable(),
    prNumber: z.number().int().positive().nullable(),
    prState: z.enum(["open", "merged", "closed"]).nullable(),
  }).strict(),
  z.object({ kind: z.literal("deleted-task"), formerTaskId: z.string().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("unowned"), origin: z.enum(["worktrees", "check-worktrees", "holding"]) }).strict(),
]);
export type WorktreeCleanupOwnership = z.infer<typeof WorktreeCleanupOwnershipSchema>;

export const WorktreeBlockingFileSchema = z.object({
  /** Git porcelain code (`M`, `A`, `D`, `R`, `??`, ...) or `local` for a folder Git does not track. */
  status: z.string().min(1).max(8),
  /** Checkout-relative, never an absolute host path. */
  path: z.string().min(1).max(1024),
  bytes: z.number().int().nonnegative().nullable(),
}).strict();
export type WorktreeBlockingFile = z.infer<typeof WorktreeBlockingFileSchema>;

export const WorktreeUnpushedCommitSchema = z.object({
  sha: z.string().min(4).max(64),
  subject: z.string().max(WORKTREE_CLEANUP_COMMIT_SUBJECT_LIMIT),
}).strict();
export type WorktreeUnpushedCommit = z.infer<typeof WorktreeUnpushedCommitSchema>;

const CheckoutPresence = z.enum(["registered", "unregistered", "missing-registered", "missing", "unknown"]);
export const CleanupCaseSchema = z.object({
  caseId: IssueKey,
  generation: IssueKey,
  /** One uninterrupted period of attention. Earlier projections have no incident id. */
  incident: IssueKey.optional(),
  occurrence: z.string().length(64),
  /** Last material state. Before the first transition, occurrence itself is the fingerprint. */
  materialFingerprint: z.string().length(64).optional(),
  sourceId: IssueKey,
  presence: CheckoutPresence,
  /** Retained only while the current inspection cannot verify presence. */
  confirmedPresence: CheckoutPresence.exclude(["unknown"]).optional(),
  blocker: z.enum(["archive", "occupancy", "quarantine", "lease", "local-work", "unpushed", "repository", "holding", "inspection"]),
  /** The interrupted operation may change without the holding entry leaving the inventory. */
  holdingState: z.enum(["moving", "restoring", "purging"]).optional(),
  actionability: z.enum(["inspect", "locked", "repair", "recover"]),
  previewKnown: z.boolean(),
  /** What the card may delete: every case whose owner has finished. */
  checkout: z.object({
    /** The provider Save would keep local files through. Absent when only Delete is possible. */
    provider: z.enum(["git", "mission"]).optional(),
    /** The reviewed state a button authorizes. */
    revision: z.string().length(64),
    ignoredPaths: z.array(z.string().max(1024)).max(WORKTREE_CLEANUP_FILE_PREVIEW_LIMIT).optional(),
    /** Ignored env files that differ from, or are missing in, the main checkout. Null when unreadable. */
    envFiles: z.number().int().nonnegative().nullable().optional(),
    /** Ignored files and folders, other than build output and env files, with no identical copy in
     * the main checkout: the first one and how many. Null when unreadable. */
    ignoredOnlyHere: z.object({ path: z.string().max(1024), count: z.number().int().positive() }).strict().nullable().optional(),
    /** How many of the local files lose nothing with the checkout: deletions, and files the main
     * checkout holds byte for byte. */
    localElsewhere: z.number().int().positive().optional(),
    /** HEAD is detached and a branch still holds its unpushed commits, so Delete keeps them. */
    commitsOnBranch: z.literal(true).optional(),
    /** An archive still reads this folder and was never saved. Delete discards it. */
    unarchived: z.literal(true).optional(),
  }).strict().optional(),
  /** Why a one-off checkout lost its offer: it is no longer on its task's branch. */
  offBranch: z.literal(true).optional(),
  recoveryAction: z.enum(["repair", "recover"]).optional(),
  submission: z.object({
    archiveId: z.string(), episode: z.string().nullable(), files: z.array(z.string()).max(512),
    fingerprint: z.string().length(64), hasDigests: z.boolean(),
  }).strict().optional(),
  // Last verified identities let an inconclusive read retain a dismissal.
  resource: IssueKey,
  physical: IssueKey.nullable(),
  repository: IssueKey.nullable(),
}).strict();
export type CleanupCase = z.infer<typeof CleanupCaseSchema>;

export function canSelectCleanupCase(info: CleanupCase): boolean {
  return info.actionability !== "locked";
}

export const WorktreeCleanupIssueSchema = z.object({
  recovery: CleanupCaseSchema.optional(),
  /** Deterministic: `task:`, `slot:`, `leftover:`, `registered:`, `unknown:` or `holding:` and the owner's id. */
  id: IssueKey,
  targetKind: z.enum(WORKTREE_CLEANUP_TARGET_KINDS),
  sweepClass: z.enum(SWEEP_CLASSES),
  ownership: WorktreeCleanupOwnershipSchema,
  label: z.string().max(500),
  repoName: z.string().max(500).nullable(),
  repoRoot: z.string().max(4096).nullable(),
  branch: z.string().max(500).nullable(),
  path: z.string().max(4096),
  slotOrdinal: z.number().int().nonnegative().nullable(),
  /** How many checkouts the record stands for: a multi-repository task is cleaned up whole. */
  checkoutCount: z.number().int().nonnegative(),
  diskBytes: z.number().int().nonnegative().nullable(),
  /** Why the sweep left it, sanitized of absolute paths. */
  reason: z.string().max(WORKTREE_CLEANUP_REASON_LIMIT),
  risks: z.array(z.enum(WORKTREE_CLEANUP_RISK_FLAGS)).max(WORKTREE_CLEANUP_RISK_FLAGS.length),
  blockingFiles: z.array(WorktreeBlockingFileSchema).max(WORKTREE_CLEANUP_FILE_PREVIEW_LIMIT),
  blockingFilesTotal: z.number().int().nonnegative(),
  unpushedCommits: z.array(WorktreeUnpushedCommitSchema).max(WORKTREE_CLEANUP_COMMIT_PREVIEW_LIMIT),
  unpushedCommitsTotal: z.number().int().nonnegative(),
  /** `ownership.kind !== "task" || isInboxCleanableTaskStatus(ownership.taskStatus)`. */
  cleanable: z.boolean(),
  /** `cleanable` and owned by a task that completed (`done`): the card pre-checks only these. */
  defaultSelected: z.boolean(),
  /** First seen; kept across sweeps while the id stays flagged. */
  detectedAt: When,
}).strict();
export type WorktreeCleanupIssue = z.infer<typeof WorktreeCleanupIssueSchema>;

export const RecoveryIssueSchema = WorktreeCleanupIssueSchema.extend({ recovery: CleanupCaseSchema });
export type RecoveryIssue = z.infer<typeof RecoveryIssueSchema>;

export const WorktreeCleanupQaExchangeSchema = z.object({
  id: IssueKey,
  question: z.string().max(2000),
  answerMarkdown: z.string().max(16_000),
  /** Ids given prioritized deep inspection for this answer. */
  inspectedIds: z.array(IssueKey).max(WORKTREE_CLEANUP_ISSUE_LIMIT),
  askedAt: When,
  answeredAt: When,
  /** Set when the model failed and the read-only findings were returned as they are. */
  fallbackReason: z.string().max(500).nullable(),
}).strict();
export type WorktreeCleanupQaExchange = z.infer<typeof WorktreeCleanupQaExchangeSchema>;

export const WorktreeCleanupPendingQuestionSchema = z.object({
  id: IssueKey,
  question: z.string().max(2000),
  askedAt: When,
}).strict();
export type WorktreeCleanupPendingQuestion = z.infer<typeof WorktreeCleanupPendingQuestionSchema>;

export const WorktreeCleanupAttentionStateSchema = z.object({
  capability: z.literal("inspect").optional(),
  receiptRevision: When.optional(),
  revision: When.optional(),
  totalCases: Count.optional(),
  visibleCases: Count.optional(),
  issues: z.array(WorktreeCleanupIssueSchema).max(WORKTREE_CLEANUP_ISSUE_LIMIT),
  /** Non-null while a question is being investigated in the background. */
  pendingQuestion: WorktreeCleanupPendingQuestionSchema.nullable(),
  /** The current unresolved stretch's exchanges, newest last. */
  qaHistory: z.array(WorktreeCleanupQaExchangeSchema).max(WORKTREE_CLEANUP_QA_HISTORY_LIMIT),
  /** The checkbox selection saved when a question was asked, restored when the card returns. */
  savedSelectedIds: z.array(IssueKey).max(WORKTREE_CLEANUP_ISSUE_LIMIT).nullable(),
  /** Bumped whenever an answer lands, so the card comes back into To answer. */
  resurfaceRevision: z.number().int().nonnegative(),
  lastSweepAt: When.nullable(),
}).strict();
export type WorktreeCleanupAttentionState = z.infer<typeof WorktreeCleanupAttentionStateSchema>;

export const EMPTY_WORKTREE_CLEANUP_ATTENTION_STATE: WorktreeCleanupAttentionState = Object.freeze({
  issues: [], pendingQuestion: null, qaHistory: [], savedSelectedIds: null, resurfaceRevision: 0, lastSweepAt: null,
}) as WorktreeCleanupAttentionState;

/** A fresh, mutable copy of the empty state. */
export function emptyWorktreeCleanupAttention(): WorktreeCleanupAttentionState {
  return { issues: [], pendingQuestion: null, qaHistory: [], savedSelectedIds: null, resurfaceRevision: 0, lastSweepAt: null };
}

export const CleanupCasePageSchema = z.object({
  dismissed: z.record(IssueKey, Count),
  issues: z.array(RecoveryIssueSchema).max(WORKTREE_CLEANUP_ISSUE_LIMIT),
  total: Count,
  revision: Count,
}).strict();
export type CleanupCasePage = z.infer<typeof CleanupCasePageSchema>;

/** The item id a case's dismissals are stored under, timed or not. */
export const cleanupCaseItemId = (caseId: string) => "cleanup-case:" + caseId;
export const cleanupCaseKey = (c: CleanupCase) => ({
  itemId: cleanupCaseItemId(c.caseId), occurrence: c.occurrence,
});

/** The whole card's row in the Inbox, and the item id a timed dismissal of it is stored under. */
export const CLEANUP_CARD_ITEM_ID = "worktree-cleanup";

const DAY = 24 * 60 * 60_000;
/** How long Dismiss can hide the card or a case. Only the id crosses the wire; the daemon owns the clock. */
export const CLEANUP_SNOOZE_DELAYS = [
  { id: "1d", label: "1 day", ms: DAY },
  { id: "3d", label: "3 days", ms: 3 * DAY },
  { id: "1w", label: "1 week", ms: 7 * DAY },
  { id: "1mo", label: "1 month", ms: 30 * DAY },
] as const;
export type CleanupSnoozeDelayId = (typeof CLEANUP_SNOOZE_DELAYS)[number]["id"];

/** `POST /api/worktrees/inbox-cleanup/snooze`: hide the card (`card`) or these cases for `delay`,
 * or bring them back now with a null `delay`. */
export const SnoozeCleanupRequest = z.object({
  target: z.union([z.literal("card"), z.array(IssueKey).min(1).max(WORKTREE_CLEANUP_ISSUE_LIMIT)]),
  delay: z.enum(CLEANUP_SNOOZE_DELAYS.map(d => d.id) as [CleanupSnoozeDelayId, ...CleanupSnoozeDelayId[]]).nullable(),
}).strict();
export type SnoozeCleanupRequest = z.infer<typeof SnoozeCleanupRequest>;

export type AttentionSnoozeTimes = ReadonlyMap<string, { rule: string; until: number }>;

/** When a timed dismissal of this row ends, or null when none holds it. Unlike `caseDismissed`, a
 * change to the checkout never ends one early. */
export function cleanupSnoozedUntil(itemId: string, snoozes: AttentionSnoozeTimes | null | undefined, now?: number): number | null {
  const snooze = snoozes?.get(itemId);
  return snooze?.rule === "worktree-cleanup" && (now === undefined || now < snooze.until) ? snooze.until : null;
}

export function caseDismissed(c: CleanupCase, dismissed: ReadonlyMap<string, string>): boolean {
  return dismissed.get(cleanupCaseKey(c).itemId) === c.occurrence;
}

/** `POST /api/worktrees/inbox-cleanup`: the fixed ids the card showed. No wildcard, ever. */
export const InboxWorktreeCleanupRequestSchema = z.object({
  itemIds: z.array(IssueKey).min(1).max(WORKTREE_CLEANUP_ISSUE_LIMIT),
}).strict();
export type InboxWorktreeCleanupRequest = z.infer<typeof InboxWorktreeCleanupRequestSchema>;

export const INBOX_WORKTREE_CLEANUP_FAILURE_CODES = ["occupied", "active-task", "not-found", "git-error", "fs-error"] as const;
export type InboxWorktreeCleanupFailureCode = (typeof INBOX_WORKTREE_CLEANUP_FAILURE_CODES)[number];

const INBOX_CLEANUP_OCCUPIED_PATTERN = /occup|in use by|process(?:es)? (?:are )?(?:using|occup)|unknown.*occup|reserved|already being cleaned up/i;
const INBOX_CLEANUP_FS_PATTERN = /archive|could not be published|ENOENT|EACCES|EPERM|EBUSY|ENOTEMPTY|unlink|rmdir/i;

/**
 * Single fallback policy mapping lower-layer cleanup refusal prose to its stable Inbox failure
 * code when the lower layer does not return a typed code. Shared across the Inbox coordinator
 * and slot cleanup so the same refusal maps to the same code from every entry point.
 */
export function classifyInboxCleanupFailure(reason: string): InboxWorktreeCleanupFailureCode {
  if (INBOX_CLEANUP_OCCUPIED_PATTERN.test(reason)) return "occupied";
  if (INBOX_CLEANUP_FS_PATTERN.test(reason)) return "fs-error";
  return "git-error";
}

export interface InboxWorktreeCleanupResult {
  cleaned: Array<{ id: string; label: string; freedBytes: number | null }>;
  failed: Array<{ id: string; label: string; error: string; code: InboxWorktreeCleanupFailureCode }>;
  state: WorktreeCleanupAttentionState;
}

/** `POST /api/worktrees/inbox-cleanup/question`. */
export const InboxWorktreeQuestionRequestSchema = z.object({
  question: z.string().trim().min(1).max(2000),
  /** The flagged ids the card showed. */
  itemIds: z.array(IssueKey).min(1).max(WORKTREE_CLEANUP_ISSUE_LIMIT),
  /** The checked ids, restored when the card returns with the answer. */
  selectedIds: z.array(IssueKey).max(WORKTREE_CLEANUP_ISSUE_LIMIT).default([]),
}).strict();
export type InboxWorktreeQuestionRequest = z.infer<typeof InboxWorktreeQuestionRequestSchema>;

export interface InboxWorktreeQuestionAccepted {
  ok: true;
  questionId: string;
  state: WorktreeCleanupAttentionState;
}

/** Persisted daemon state: a bounded run history, the last day's sweeps, the paths the operator restored, the digest of the last inbox notice, and what needs the operator now. */
const ListingFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const SweepStateSchema = z
  .object({
    runs: z.array(SweepSummarySchema).max(64).default([]),
    recent: z.array(SweepRecordSchema).max(SWEEP_RECORD_LIMIT).default([]),
    restored: z.array(RestoredPathSchema).max(RESTORED_PATH_LIMIT).default([]),
    noticeDigest: z.string().max(128).nullable().default(null),
    // Absent from state an older daemon wrote, and damaged attention costs only itself: the
    // next sweep rebuilds it, and the run history beside it is kept.
    attention: WorktreeCleanupAttentionStateSchema.default(emptyWorktreeCleanupAttention).catch(emptyWorktreeCleanupAttention),
    /**
     * The operator's approval to purge the older copies of ignored files, for exactly the list
     * they were shown. Damaged approval reads as none, which keeps every such copy.
     */
    legacyEvidenceDrain: z.object({ acknowledgedAt: When, listingFingerprint: ListingFingerprintSchema }).strict()
      .nullable().default(null).catch(null),
  })
  .strict();
export type SweepState = z.infer<typeof SweepStateSchema>;

/** Read persisted sweep state; anything that does not parse reads as no history rather than failing the sweep. */
export function readSweepState(raw: unknown): SweepState {
  const parsed = SweepStateSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : SweepStateSchema.parse({});
}

export const HELD_KINDS = ["checkout", "folder", "registration"] as const;
export type HeldKind = (typeof HELD_KINDS)[number];

/** One leftover in the holding area, restorable until `purgeAt`. */
export interface HeldCheckoutView {
  id: string;
  kind: HeldKind;
  class: SweepClass;
  originalPath: string;
  heldAt: number;
  purgeAt: number;
  bytes: number | null;
}

/** Held entries per page: the view carries the newest page, and `GET .../held?offset=` the rest. */
export const HELD_PAGE_SIZE = 50;

/** One page of the holding area, newest first. */
export interface HeldPage {
  items: HeldCheckoutView[];
  offset: number;
  total: number;
}

/** Due copies of ignored files per page: the view carries the first page, the route the rest. */
export const IGNORED_EVIDENCE_PAGE_SIZE = 50;

/** One copy of a removed worktree's ignored files whose hold has passed. */
export interface IgnoredEvidenceDueEntry {
  /** `<checkoutName>/<batchName>`, unique in `worktree-ignored-evidence`. */
  id: string;
  checkoutName: string;
  batchName: string;
  createdAt: number;
  purgeAt: number;
  /** Null until it has been measured, or when it could not be. */
  bytes: number | null;
  /** Kept with no manifest, so it is purged only once the operator approves the listing. */
  legacy: boolean;
  /** Its purge started and stopped part-way. The next sweep in On finishes it. */
  interruptedPurge?: boolean;
}

/** One page of the due copies, earliest end date first. */
export interface IgnoredEvidencePage {
  items: IgnoredEvidenceDueEntry[];
  offset: number;
  total: number;
  legacyDueCount: number;
  legacyPendingApproval: boolean;
  /** Names the exact due legacy copies. The approval sends it back. Null when there are none. */
  listingFingerprint: string | null;
}

/** The kept copies of ignored files, and what the sweep would purge. Sizes sum what is measured. */
export interface IgnoredEvidenceSummary {
  totalCount: number;
  totalBytes: number;
  /** The earliest end date still ahead. Null when nothing is waiting for one. */
  nextPurgeAt: number | null;
  /** Copies kept past their hold, or not, because their worktree can still be restored. */
  protectedCount: number;
  dueCount: number;
  dueBytes: number;
  legacyDueCount: number;
  legacyPendingApproval: boolean;
  listingFingerprint: string | null;
  /** Links, files and unreadable manifests the sweep does not recognise and never removes. */
  unrecognizedCount: number;
  /** The first `IGNORED_EVIDENCE_PAGE_SIZE` due copies; `dueCount` says how many there are. */
  dueEntries: IgnoredEvidenceDueEntry[];
}

/** `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`. */
export const AcknowledgeLegacyEvidenceRequestSchema = z.object({ listingFingerprint: ListingFingerprintSchema }).strict();

/** The last 24 hours of sweeps, for Settings and for `worktrees.automaticCleanup.summary`. */
export type SweepDay = {
  sweeps: number;
  reclaimed: SweepTally;
  purged: SweepTally;
};

export interface AutomaticCleanupView {
  mode: AutomaticCleanupMode;
  holdDays: number;
  pauseRetention: boolean | null;
  running: boolean;
  last: SweepSummary | null;
  day: SweepDay;
  /** The newest `HELD_PAGE_SIZE` held entries; `heldTotal.count` says how many there are in all. */
  held: HeldCheckoutView[];
  heldTotal: SweepTally;
  /** Present only while `worktree-evidence-cleanup` is on. */
  ignoredEvidence?: IgnoredEvidenceSummary;
}

export function emptyClassTally(): Record<SweepClass, SweepTally> {
  return Object.fromEntries(SWEEP_CLASSES.map((c) => [c, { count: 0, bytes: 0 }])) as Record<SweepClass, SweepTally>;
}

export function totalReclaimed(summary: Pick<SweepSummary, "reclaimed">): SweepTally {
  return SWEEP_CLASSES.reduce((sum, c) => ({
    count: sum.count + summary.reclaimed[c].count,
    bytes: sum.bytes + summary.reclaimed[c].bytes,
  }), { count: 0, bytes: 0 });
}

const DAY_MS = 24 * 60 * 60 * 1000;

const addTally = (a: SweepTally, b: SweepTally): SweepTally => ({ count: a.count + b.count, bytes: a.bytes + b.bytes });

/**
 * Record one finished sweep, dropping records older than a day. Dry runs reclaim and purge
 * nothing, so they count only as sweeps.
 */
export function recordSweep(recent: readonly SweepRecord[], run: SweepSummary): SweepRecord[] {
  const none = { count: 0, bytes: 0 };
  const next: SweepRecord = {
    at: run.finishedAt,
    sweeps: 1,
    reclaimed: run.mode === "on" ? totalReclaimed(run) : none,
    purged: run.mode === "on" ? run.purged : none,
  };
  const kept = [...recent.filter((record) => record.at > run.finishedAt - DAY_MS), next].sort((a, b) => a.at - b.at);
  while (kept.length > SWEEP_RECORD_LIMIT) {
    const [oldest, following] = kept as [SweepRecord, SweepRecord];
    kept.splice(0, 2, {
      at: following.at,
      sweeps: oldest.sweeps + following.sweeps,
      reclaimed: addTally(oldest.reclaimed, following.reclaimed),
      purged: addTally(oldest.purged, following.purged),
    });
  }
  return kept;
}

/** The sweeps that finished in the 24 hours before `now`, summed. */
export function sweepDay(recent: readonly SweepRecord[], now: number): SweepDay {
  return recent.filter((record) => record.at > now - DAY_MS && record.at <= now).reduce<SweepDay>((day, record) => ({
    sweeps: day.sweeps + record.sweeps,
    reclaimed: addTally(day.reclaimed, record.reclaimed),
    purged: addTally(day.purged, record.purged),
  }), { sweeps: 0, reclaimed: { count: 0, bytes: 0 }, purged: { count: 0, bytes: 0 } });
}

// The recovery projection already expands tasks into individual repository positions.
// Neither a legacy source id nor a client pathname is a selection.
const CleanupDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const CleanupRequestId = z.string().uuid();
const CleanupSelection = z.object({ id: CleanupDigest, generation: CleanupDigest }).strict();
const CleanupAction = z.object({ requestId: CleanupRequestId, action: z.enum(["ordinary", "force", "repair", "recover", "save", "delete"]) }).strict();
export const CleanupPreviewRequest = CleanupAction.extend({
  checkoutRevision: CleanupDigest.optional(),
  removeEmpty: z.literal(true).optional(),
  copy: z.object({
    fingerprint: CleanupDigest, originalConfirmed: z.literal(true),
    files: z.array(z.object({
      name: z.string().min(1).max(1100), data: z.string().max(12_000_000),
    }).strict()).min(1).max(512),
  }).strict().optional(),
  targets: z.array(CleanupSelection).min(1).max(WORKTREE_CLEANUP_ISSUE_LIMIT)
    .refine(rows => new Set(rows.map(r => r.id)).size === rows.length, "Duplicate checkout"),
}).refine(r => (r.action === "recover") === !!r.copy &&
  (!(r.action === "recover" || r.action === "repair") || r.targets.length === 1), "Review one obligation at a time")
  .refine(r => (r.action === "save" || r.action === "delete")
    ? !!r.checkoutRevision && r.targets.length === 1 : !r.checkoutRevision, "Select one current task checkout")
  .refine(r => !r.removeEmpty || (r.action === "ordinary" && r.targets.length === 1), "Remove one reviewed empty folder at a time");
export const CleanupExecutionRequest = CleanupAction.extend({ token: CleanupDigest });
export type CleanupPreviewRequest = z.infer<typeof CleanupPreviewRequest>;
export type CleanupExecutionRequest = z.infer<typeof CleanupExecutionRequest>;

export const cleanupReasons = {
  saved: "Local files verified in Archives. The branch was kept.",
  released: "No local files needed archiving. The branch was kept.",
  preservation: "Couldn’t verify a complete copy. Keep the checkout and review its local files in Worktrees.",
  captureFailed: "Couldn’t publish the checkout archive. Check the original files and Archives access, then choose Save again.",
  ignored: "Some ignored files would be lost. Move them somewhere safe before saving.",
  deleted: "Checkout deleted without a backup. Branches were kept.",
  abandoned: "Cleared from the card. No files were deleted.",
  gitBusy: "Git has locked the index. This check left the lock in place.",
  checkTimeout: "The read-only Git check timed out. No files changed.",
  contention: "Another cleanup is busy. This check changed no files.",
  repaired: "Record repaired. No files deleted.",
  recovered: "Original submission published and verified.",
  invalidCopy: "Copy could not be verified. Check the original names, contents and supporting files. The submission remains on hold.",
  unavailable: "Source unavailable. Force cannot recreate missing files.",
  custody: "This storage allows other writers to replace files during removal. Inspect the checkout in Worktrees.",
  registration: "Git registration cannot be isolated. Check worktree links and locks in the main repository.",
  provenance: "Managed ownership is unverified. Identify the repository before removing anything.",
  lease: "Slot destruction cannot be isolated from reuse. Inspect the lease in Worktrees.",
  position: "This provider cannot isolate the selected task checkout. Review attached repositories in Worktrees.",
  partial: "Directory removed. Git registration remains. Reconcile it in Worktrees.",
  filesRemain: "Some files remain. Inspect them in Worktrees before continuing.",
  slotRemains: "The pool still reserves this slot. Review the lease in Worktrees.",
  manifestRemains: "The holding manifest remains. Check the holding area before continuing.",
  recordsRemain: "Cleanup records remain. Review them in Worktrees before continuing.",
  permanent: "Permanently removed. No holding copy was created.",
  locked: "The task is active. Wait for it to finish.",
  archive: "Archive incomplete. Review the original submission in Archives.",
  holding: "The holding area still protects this copy. Inspect it in Worktrees.",
  missing: "Checkout missing. Review the outstanding records in Worktrees.",
  inspection: "Ownership or contents unverified. Inspect the checkout in Worktrees.",
  occupied: "Checkout may be in use. Check sessions and grants first.",
  local: "Local work or unpublished commits need review. Preserve them first.",
  branch: "Not on its task’s branch. Switch the checkout back to that branch, then check again.",
  deletion: "Deletion unavailable. Concurrent edits cannot be excluded during removal.",
  capture: "Removal unavailable. This storage cannot guarantee that only the reviewed folder moves.",
  reset: "Pool return unavailable. Concurrent edits cannot be excluded during reset.",
  changed: "Checkout or owner changed. Review the current case.",
  interrupted: "Check interrupted before any changes. Review the current case.",
  uncertain: "Outcome unknown. Reconcile the checkout and registration before continuing.",
  empty: "Empty unowned folder. Removal requires a separate review.",
  verified: "Verified by the checkout owner.",
};
export type CleanupReason = keyof typeof cleanupReasons;

/** No shipped remover or reset fences a writer holding an open file. There is
 * deliberately no flag or request parameter that can override this refusal. */
export function ordinaryCleanupBlocker(issue: WorktreeCleanupIssue): CleanupReason {
  const info = issue.recovery;
  if (!info) return "inspection";
  if (info.actionability === "locked" || (issue.ownership.kind === "task" &&
    !isInboxCleanableTaskStatus(issue.ownership.taskStatus))) return "locked";
  if (info.blocker === "archive") return "archive";
  if (issue.targetKind === "holding-entry") return "holding";
  if (info.presence.startsWith("missing")) return "missing";
  if (info.blocker === "occupancy") return "occupied";
  // Before local work, which alone never withdraws the offer.
  if (info.offBranch) return "branch";
  if (issue.blockingFilesTotal || issue.unpushedCommitsTotal ||
      issue.risks.some(r => r === "local-changes" || r === "unpushed-commits")) return "local";
  if (!info.previewKnown || info.presence === "unknown" || issue.targetKind === "unknown-repository") return "inspection";
  return issue.sweepClass === "pool-lease" || issue.targetKind === "pool-slot" ? "reset" : "deletion";
}

const CleanupReasonSchema = z.enum(Object.keys(cleanupReasons) as [CleanupReason, ...CleanupReason[]]);
export const ForceChoices = z.array(CleanupSelection.extend({
  blocker: CleanupReasonSchema.nullable(),
})).max(WORKTREE_CLEANUP_ISSUE_LIMIT);

export const ForceLoss = z.object({
  branch: z.string().max(500).nullable(),
  files: Bytes.nullable(),
  ignored: Bytes.nullable(),
  unpublished: Bytes.nullable(),
  unlock: z.boolean(),
  heldCopy: z.boolean(),
}).strict();
export type ForceLoss = z.infer<typeof ForceLoss>;

export const CLEANUP_RETRY_SLOTS = [1, 2] as const;
const CleanupRetrySlot = z.literal(CLEANUP_RETRY_SLOTS);
export const CleanupRetryControl = CleanupSelection.extend({
  requestId: CleanupRequestId, slot: CleanupRetrySlot,
  action: z.enum(["retry", "stop"]),
});
export type CleanupRetryControl = z.infer<typeof CleanupRetryControl>;

export const retryStops = {
  exhausted: "No retries left. Check again with a new selection.",
  stopped: "Retries stopped.",
  dismissed: "Case dismissed. Retries stopped.",
  disabled: "Cleanup preview disabled. Retries stopped.",
  reviewed: "Review confirmed. Retries stopped.",
  changed: "Selection changed. Review the current case.",
  settled: "No further automatic retries.",
  interrupted: "Interrupted attempt. Reconcile before continuing.",
};
const CleanupRetry = z.object({
  attempts: z.array(z.object({ at: When, reason: CleanupReasonSchema })).min(1).max(1 + CLEANUP_RETRY_SLOTS.length),
  slot: CleanupRetrySlot,
  dueAt: When.nullable(),
  running: z.boolean(), paused: z.boolean(),
  stop: z.enum(Object.keys(retryStops) as [keyof typeof retryStops, ...(keyof typeof retryStops)[]]).nullable(),
}).refine(({ running, stop, paused, dueAt }) => {
  // Stop cancels future checks, including while the current check finishes.
  // Only a scheduled check can be paused, and a pause retains its deadline.
  if (running || stop) return dueAt === null && !paused;
  return dueAt !== null;
}).readonly();
export type CleanupRetry = z.infer<typeof CleanupRetry>;

export function cleanupRetryProgress(retry: CleanupRetry) {
  const total = CLEANUP_RETRY_SLOTS.length;
  const remaining = retry.stop ? 0 : total - retry.slot + (retry.running ? 0 : 1);
  return { total, remaining };
}

export const CleanupTargetResult = CleanupSelection.extend({
  retry: CleanupRetry.optional(),
  loss: ForceLoss.optional(),
  record: z.string().optional(),
  savedArchiveKey: z.string().optional(),
  archiveIds: z.array(z.string()).optional(),
  // History adds this from current cases. The saved receipt keeps the original obligations.
  recoverableArchiveIds: z.array(z.string()).optional(),
  caseId: CleanupDigest, path: z.string().max(4096), repository: z.string().max(4096).nullable(),
  kind: z.enum(WORKTREE_CLEANUP_TARGET_KINDS),
  presence: CheckoutPresence,
  stagingPath: z.string().optional(),
  outcome: z.enum(["pending", "running", "ready", "repaired", "recovered", "removed", "returned", "absent", "skipped", "blocked", "failed", "uncertain"]),
  reason: CleanupReasonSchema,
  /** Why a Delete was refused, in the refusing owner's own words, without absolute paths. */
  detail: z.string().max(WORKTREE_CLEANUP_REASON_LIMIT).optional(),
  freedBytes: Bytes.nullable(),
  updatedAt: When,
});
export type CleanupTargetResult = z.infer<typeof CleanupTargetResult>;
const CleanupResults = z.array(CleanupTargetResult).min(1).max(WORKTREE_CLEANUP_ISSUE_LIMIT);
export const CleanupReceipt = CleanupAction.extend({
  startedAt: When, finishedAt: When.nullable(),
  targets: CleanupResults,
});
export type CleanupReceipt = z.infer<typeof CleanupReceipt>;
export const CleanupReview = CleanupExecutionRequest.extend({ expiresAt: When, targets: CleanupResults });
export type CleanupReview = z.infer<typeof CleanupReview>;
export const CleanupHistory = z.object({
  active: z.array(z.object({ requestId: CleanupRequestId, target: CleanupTargetResult }))
    .max(WORKTREE_CLEANUP_ISSUE_LIMIT).optional(),
  items: z.array(CleanupReceipt).max(WORKTREE_CLEANUP_HISTORY_PAGE_SIZE),
  more: z.boolean(),
});
