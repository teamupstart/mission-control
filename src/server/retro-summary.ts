import type { RetroReason, RetroSummary } from "@shared/types.ts";

// The retro-worthiness rule, alone. Deliberately free of runtime imports: the dashboard offer
// (through the registry) and the outcome ledger (through both writers of `done`) read it, and the
// ledger sits under `managed-episodes.ts`, where a heavier import closes a module cycle.

/**
 * The summary for a session, or null when neither reason holds.
 *
 * Pure, and the ONE place the two halves are combined, so the registry cannot decide the
 * question differently from a test. Reason order is fixed rather than incidental:
 * `corrections` first because it is the stronger argument for a retrospective - somebody had
 * to intervene - and because a stable order keeps the rendered tooltip stable.
 */
export function retroSummary(input: {
  corrections: boolean;
  resolvedFindings: number;
}): RetroSummary | null {
  const reasons: RetroReason[] = [];
  if (input.corrections) reasons.push("corrections");
  if (input.resolvedFindings > 0) reasons.push("findings");
  return reasons.length > 0 ? { reasons } : null;
}
