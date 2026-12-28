import { z } from "zod";
import { attentionDismissalKeys } from "@shared/inbox/fold.ts";
import {
  caseDismissed, cleanupCaseKey, cleanupSnoozedUntil, holdingCleanupIssueId, WORKTREE_CLEANUP_ISSUE_LIMIT, WorktreeCleanupAttentionStateSchema,
  RecoveryIssueSchema, type RecoveryIssue, type WorktreeCleanupAttentionState,
} from "@shared/worktree-automatic-cleanup.ts";
import { dismissAttentionItems, listAttentionDismissals } from "../attention-dismissals.ts";
import { listAttentionSnoozes } from "../attention-snoozes.ts";
import { inTransaction, openDb } from "../db.ts";
import { stopRetries } from "./cleanup-receipts.ts";
import type { StuckHoldingEntry } from "./holding.ts";

const Projection = z.object({
  state: WorktreeCleanupAttentionStateSchema.extend({
    capability: z.literal("inspect"),
    issues: z.array(RecoveryIssueSchema).max(WORKTREE_CLEANUP_ISSUE_LIMIT),
  }),
  cases: z.array(RecoveryIssueSchema),
});
export type CleanupProjection = z.infer<typeof Projection>;
/** Marks a row whose saved ticks are all the operator's own. Earlier builds copied in the older
 * card's automatic ticks, and here a tick is one click from a delete. */
const StoredProjection = Projection.extend({ operatorTicks: z.literal(true).optional() });

export function readCleanupProjection(): CleanupProjection | null {
  const row = openDb().prepare("SELECT observations FROM worktree_cleanup_projection WHERE singleton = 1").get();
  if (typeof row?.observations !== "string") return null;
  try {
    const parsed = StoredProjection.safeParse(JSON.parse(row.observations));
    if (!parsed.success) return null;
    const { operatorTicks, state, cases } = parsed.data;
    return { state: operatorTicks ? state : { ...state, savedSelectedIds: null }, cases };
  } catch {
    return null;
  }
}

export interface LegacyCleanupSnapshot {
  attention: WorktreeCleanupAttentionState;
  stuck: readonly StuckHoldingEntry[] | null;
}

/** The first projection owns the incident IDs referenced by migrated dismissals.
 * Publish decisions and retry cancellations with the projection they describe. */
export function writeCleanupProjection(projection: CleanupProjection, legacy?: LegacyCleanupSnapshot) {
  const save = (value: CleanupProjection) => {
    // A stale deadline cannot survive a change and then become current again.
    // The projection and cancellation commit together, including on boot.
    const current = new Map(value.cases.map(issue => [issue.id, issue.recovery]));
    stopRetries(row => {
      const info = current.get(row.target.id);
      return !info || info.generation !== row.target.generation || info.occurrence !== row.occurrence;
    }, "changed");
    openDb().prepare("INSERT OR REPLACE INTO worktree_cleanup_projection VALUES (1, ?)")
      .run(JSON.stringify({ ...value, operatorTicks: true }));
  };
  if (!legacy) {
    inTransaction(() => save(projection));
    return { projection, migrated: false };
  }
  return inTransaction(() => {
    const migrated = importCleanupDismissal(legacy, projection.cases);
    const committed = migrated ? {
      cases: projection.cases,
      state: { ...projection.state, ...cleanupFrontPage(projection.cases, cleanupDismissals(), cleanupSnoozed()) },
    } : projection;
    save(committed);
    return { projection: committed, migrated };
  });
}

/** The case item ids, or the card's own, that a timed dismissal holds back right now. */
export function cleanupSnoozed(now = Date.now()): ReadonlySet<string> {
  const snoozes = new Map(listAttentionSnoozes().map(row => [row.itemId, row]));
  return new Set([...snoozes.keys()].filter(id => cleanupSnoozedUntil(id, snoozes, now) !== null));
}

export function cleanupDismissals() {
  return new Map(listAttentionDismissals().map(row => [row.itemId, row.occurrence]));
}

// Existing per-case decisions (including cleared markers) always take precedence.
function importCleanupDismissal({ attention: legacy, stuck }: LegacyCleanupSnapshot, issues: RecoveryIssue[]): boolean {
  // An archive failure never recorded presence or registration at dismissal.
  // Slot and leftover paths can also be reused. Only a live holding manifest
  // links a unique legacy entry and its original path to the current checkout.
  if (!stuck?.length) return false;
  const dismissed = cleanupDismissals();
  const [key] = attentionDismissalKeys({ kind: "worktree_cleanup", id: "worktree-cleanup", state: legacy });
  if (!key || !legacy.issues.length || dismissed.get(key.itemId) !== key.occurrence) return false;
  const manifests = new Map(stuck.map(entry => [holdingCleanupIssueId(entry.id), entry]));
  const matching = issues.flatMap(issue => {
    const c = issue.recovery;
    if (issue.targetKind !== "holding-entry" || c.presence !== "registered") return [];
    const entry = manifests.get(c.sourceId);
    const old = legacy.issues.find(item => item.id === c.sourceId);
    if (entry?.kind !== "checkout" || old?.targetKind !== "holding-entry" || old.checkoutCount !== 1 ||
        old.ownership.kind !== "unowned" || old.ownership.origin !== "holding" ||
        old.path !== entry.originalPath || issue.path !== entry.contentPath ||
        old.repoRoot !== entry.repoRoot || issue.repoRoot !== entry.repoRoot ||
        old.sweepClass !== entry.class || old.reason !== issue.reason ||
        issues.filter(other => other.recovery.sourceId === old.id).length !== 1) return [];
    const item = cleanupCaseKey(c);
    return dismissed.has(item.itemId) ? [] : [{ ...item, basis: 0 }];
  });
  if (!matching.length) return false;
  const occurrences = new Map(matching.map(item => [item.itemId, item.occurrence]));
  return dismissAttentionItems(matching, Date.now(), id => occurrences.get(id)).stored;
}

/** Keep a visible continuation at the front, even when an entire page was dismissed.
 * The shared fold still applies the window's dismissal ledger before counting. */
export function cleanupFrontPage(
  cases: RecoveryIssue[], dismissed: ReadonlyMap<string, string>, snoozed: ReadonlySet<string> = new Set(),
) {
  const visible: RecoveryIssue[] = [];
  const hidden: RecoveryIssue[] = [];
  for (const issue of cases) {
    const away = caseDismissed(issue.recovery, dismissed) || snoozed.has(cleanupCaseKey(issue.recovery).itemId);
    (away ? hidden : visible).push(issue);
  }
  return {
    issues: [...visible, ...hidden].slice(0, WORKTREE_CLEANUP_ISSUE_LIMIT),
    totalCases: cases.length, visibleCases: visible.length,
  };
}
