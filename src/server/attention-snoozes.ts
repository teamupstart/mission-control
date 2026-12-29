import { ATTENTION_SNOOZE_RULES, type AttentionSnooze } from "@shared/protocol.ts";
import { workflowItemId, workflowSnoozePrefix } from "@shared/inbox/workflow-keys.ts";
import { systemAlertItemId } from "@shared/system-notifications.ts";
import { stallRuleDismissalPrefix } from "@shared/inbox/index.ts";
import { reviewSnoozeDelay, type ReviewSnoozeDelayId } from "@shared/review-snooze.ts";
import { cleanupCaseItemId, CLEANUP_CARD_ITEM_ID, CLEANUP_SNOOZE_DELAYS, type CleanupSnoozeDelayId } from "@shared/worktree-automatic-cleanup.ts";
import { envVar } from "./config.ts";
import { inTransaction, openDb } from "./db.ts";
import { stopRetries } from "./worktrees/cleanup-receipts.ts";

/**
 * Stuck rows the operator asked to be reminded about later, under the `inbox-title-bar` flag, and
 * worktree cleanup dismissed for a period, under `worktree-cleanup-recovery`.
 *
 * Like `attention-dismissals.ts`, the daemon stores the decision and nothing else: which rows
 * exist is the fold's call (`@shared/inbox`). A snooze is the one decision that needs a return
 * time, which a dismissal cannot hold, so it has its own table.
 *
 * It comes back through the review snooze sweep (`ReviewManager.startSnoozeClock`), never a
 * timer: a timer measures process time, and a laptop that slept would hold the reminder. The
 * sweep deletes each snooze once `until` has passed and announces the change once, as
 * `attention_dismissals_changed`, which every window already refetches on. **Show now** clears a
 * snooze through the same function, so both take one path back.
 */

interface Row {
  item_id: string;
  rule: string;
  until: number;
  snoozed_at: number;
}

/** Every stored snooze, soonest back first. Expired ones stay until the sweep takes them. */
export function listAttentionSnoozes(): AttentionSnooze[] {
  const rows = openDb()
    .prepare("SELECT item_id, rule, until, snoozed_at FROM attention_snoozes ORDER BY until, item_id")
    .all() as unknown as Row[];
  return rows.flatMap((row) => {
    const rule = ATTENTION_SNOOZE_RULES.find((known) => known === row.rule);
    // A rule a newer build stored is unknown here; skipping it keeps the row hidden by nothing.
    return rule ? [{ itemId: row.item_id, rule, until: Number(row.until), snoozedAt: Number(row.snoozed_at) }] : [];
  });
}

/** Store a snooze, replacing any earlier one of the same row. */
export function snoozeAttentionItem(snooze: AttentionSnooze): AttentionSnooze {
  openDb()
    .prepare(
      `INSERT INTO attention_snoozes (item_id, rule, until, snoozed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET rule = excluded.rule, until = excluded.until, snoozed_at = excluded.snoozed_at`,
    )
    .run(snooze.itemId, snooze.rule, snooze.until, snooze.snoozedAt);
  return snooze;
}

/**
 * Delete snoozes and announce it once: the expired ones (`{ dueBy }`), or one row's (`{ itemId }`,
 * which is **Show now**). The one clear-and-broadcast path, so a row brought back early and one
 * that came back on time reach every window the same way. Returns how many were deleted; nothing
 * is announced when none was.
 */
export function releaseAttentionSnoozes(
  which: { dueBy: number } | { itemId: string },
  announce: () => void,
): number {
  const d = openDb();
  const deleted = "itemId" in which
    ? d.prepare("DELETE FROM attention_snoozes WHERE item_id = ?").run(which.itemId).changes
    : d.prepare("DELETE FROM attention_snoozes WHERE until <= ?").run(which.dueBy).changes;
  const count = Number(deleted);
  if (count > 0) announce();
  return count;
}

/**
 * Forget what the operator set aside for one session once it has been evicted: its snooze and its
 * rule-scoped Stuck dismissals. Nothing can bring the session back to hold them, and a later
 * session never reuses its id. Announced once when anything was deleted.
 */
export function forgetSessionAttention(sessionId: string, announce: () => void): number {
  const d = openDb();
  const prefix = stallRuleDismissalPrefix(sessionId);
  const deleted = inTransaction(() =>
    Number(d.prepare("DELETE FROM attention_snoozes WHERE item_id = ?").run(`stuck:${sessionId}`).changes) +
    Number(
      d.prepare("DELETE FROM attention_dismissals WHERE substr(item_id, 1, ?) = ?").run(prefix.length, prefix).changes,
    ));
  if (deleted > 0) announce();
  return deleted;
}

/** An ended or evicted run can never return to a dismissed or snoozed stop. */
export function forgetWorkflowAttention(runId: string, announce: () => void): void {
  const id = workflowItemId(runId);
  const db = openDb();
  const count = inTransaction(() =>
    Number(db.prepare("DELETE FROM attention_dismissals WHERE item_id = ?").run(id).changes)
    + Number(db.prepare("DELETE FROM attention_snoozes WHERE rule = 'workflow-run' AND instr(item_id, ?) = 1")
      .run(workflowSnoozePrefix(runId)).changes));
  if (count) announce();
}

/** Delete any active snooze or dismissal rows for a system notification inside an active DB transaction. */
export function deleteSystemNotificationAttentionRows(notificationId: string): number {
  const itemId = systemAlertItemId(notificationId);
  const db = openDb();
  return (
    Number(db.prepare("DELETE FROM attention_snoozes WHERE item_id = ?").run(itemId).changes) +
    Number(db.prepare("DELETE FROM attention_dismissals WHERE item_id = ?").run(itemId).changes)
  );
}

/** Clear any active snooze or dismissal for a system notification (on resolve, acknowledge, or reopen). */
export function forgetSystemNotificationAttention(notificationId: string, announce: () => void): void {
  const count = inTransaction(() => deleteSystemNotificationAttentionRows(notificationId));
  if (count > 0) announce();
}

/** A positive whole number of milliseconds, or null for anything else. */
function positiveMs(value: string | undefined): number | null {
  if (value === undefined || value.trim() === "") return null;
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/**
 * The snooze sweep's interval: `MISSION_SNOOZE_SWEEP_MS` when it is a positive whole number of
 * milliseconds, otherwise the shipped `fallback`. A launch setting for browser specs that wait out
 * an automatic expiry; read once, at daemon launch.
 */
export function snoozeSweepIntervalMs(fallback: number, env: Readonly<Record<string, string | undefined>> = process.env): number {
  return positiveMs(envVar("SNOOZE_SWEEP_MS", env)) ?? fallback;
}

/**
 * How long a Stuck snooze lasts: `MISSION_ATTENTION_SNOOZE_DELAY_MS` when it is set to a positive
 * whole number of milliseconds, in place of every preset's length, otherwise the chosen preset's.
 * A launch setting, never read from a request.
 */
export function attentionSnoozeLengthMs(
  delay: ReviewSnoozeDelayId,
  override: number | null = ATTENTION_SNOOZE_DELAY_OVERRIDE_MS,
): number {
  return override ?? reviewSnoozeDelay(delay).ms;
}

/** How long a timed worktree cleanup dismissal lasts, under the same launch override. */
export function cleanupSnoozeLengthMs(
  delay: CleanupSnoozeDelayId,
  override: number | null = ATTENTION_SNOOZE_DELAY_OVERRIDE_MS,
): number {
  return override ?? CLEANUP_SNOOZE_DELAYS.find(d => d.id === delay)!.ms;
}

/** `MISSION_ATTENTION_SNOOZE_DELAY_MS` as launch read it: null when unset or not a positive number. */
export function attentionSnoozeDelayOverride(env: Readonly<Record<string, string | undefined>> = process.env): number | null {
  return positiveMs(envVar("ATTENTION_SNOOZE_DELAY_MS", env));
}

/**
 * Hold the worktree cleanup card, or these cases, back for `delay`, or bring them back with null.
 * Like the dismissal that lasts until something changes, it stops the scheduled checks of what it
 * hides. One transaction, so a selection is never left half hidden.
 */
export function snoozeCleanup(target: "card" | readonly string[], delay: CleanupSnoozeDelayId | null, now: number): void {
  const itemIds = target === "card" ? [CLEANUP_CARD_ITEM_ID] : target.map(cleanupCaseItemId);
  inTransaction(() => {
    for (const itemId of itemIds) {
      if (delay) snoozeAttentionItem({ itemId, rule: "worktree-cleanup", until: now + cleanupSnoozeLengthMs(delay), snoozedAt: now });
      else openDb().prepare("DELETE FROM attention_snoozes WHERE item_id = ?").run(itemId);
    }
    if (delay) stopRetries(row => target === "card" || target.includes(row.target.caseId), "dismissed");
  });
}

/** Read once, at daemon launch, and never from a request. */
const ATTENTION_SNOOZE_DELAY_OVERRIDE_MS = attentionSnoozeDelayOverride();
