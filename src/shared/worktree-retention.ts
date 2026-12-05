/** Global task retention policy; independent of native pool reconciliation. */
export const TASK_RETENTION_DEFAULT_DAYS = 7;
export const TASK_RETENTION_MIN_DAYS = 7;
export const TASK_RETENTION_MAX_DAYS = 90;
export const RETENTION_DAY_MS = 24 * 60 * 60 * 1000;
export const RETENTION_OBSERVE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Base cleanup deadline before the ledger applies policy-change grace. */
export function worktreeRetentionCutoff(lastChangedAt: number, unownedSince: number | null, retentionMs: number): number {
  return Math.max(lastChangedAt, unownedSince ?? 0) + retentionMs;
}

/** Tolerate old or damaged stored configuration without disabling destructive-boundary safety. */
export function normalizeTaskRetentionDays(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return TASK_RETENTION_DEFAULT_DAYS;
  return Math.max(TASK_RETENTION_MIN_DAYS, Math.min(TASK_RETENTION_MAX_DAYS, Math.floor(value)));
}

/** How long a verified managed-session recovery diff stays restorable. Applies to future items. */
export const RECOVERY_DIFF_RETENTION_DEFAULT_DAYS = 14;
export const RECOVERY_DIFF_RETENTION_MIN_DAYS = 1;
export const RECOVERY_DIFF_RETENTION_MAX_DAYS = 365;

/** A damaged stored value falls back to the default rather than expiring recovery data early. */
export function normalizeRecoveryDiffRetentionDays(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < RECOVERY_DIFF_RETENTION_MIN_DAYS ||
      value > RECOVERY_DIFF_RETENTION_MAX_DAYS) return RECOVERY_DIFF_RETENTION_DEFAULT_DAYS;
  return value;
}
