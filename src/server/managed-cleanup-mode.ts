import { envVar } from "./config.ts";

/**
 * The cleanup mode an explicit managed-session end obligation runs under.
 *
 * `configured` is the default (no override), `enforce` is the explicit override, and any other
 * value of `WORKTREE_CLEANUP_PREVIEW` is `report-only`, matching `worktreeCleanupReportOnly`.
 * Recovery capture admission (Phase 2) and guarded provider return (Phase 3) both consult
 * `managedCleanupPermits`, so the two stages cannot disagree. The legacy retention window has
 * no say in this explicit-end policy.
 */
export type ManagedCleanupMode = "configured" | "enforce" | "report-only";

/** Read on every call so a changed daemon environment applies to the next side effect. */
export function managedCleanupMode(value = envVar("WORKTREE_CLEANUP_PREVIEW")): ManagedCleanupMode {
  if (!value) return "configured";
  return value === "enforce" ? "enforce" : "report-only";
}

/** Configured and enforce permit processing subject to all other guards; report-only holds. */
export function managedCleanupPermits(mode: ManagedCleanupMode = managedCleanupMode()): boolean {
  return mode !== "report-only";
}

export const REPORT_ONLY_RECOVERY_HOLD =
  "Report-only cleanup mode: recovery capture waits until cleanup is configured or enforced.";

export const REPORT_ONLY_RETURN_HOLD =
  "Report-only cleanup mode: the checkout stays held and nothing is reset, removed or released until cleanup is configured or enforced.";
