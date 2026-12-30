import type { FailureKind } from "./quiet.ts";
import { V2_TIMES, backoff } from "./times.ts";

// When a session whose turn failed is told to go on (plan section 5). Pure.

/**
 * `tries` is how often it was already told since its last good turn, `blockedUntil` when its
 * account's usage limit resets. A reset nobody knows is five hours after the failure there, so null
 * means that nothing blocks the account. The answer is null when telling it would only fail again.
 */
export function continueAt(kind: FailureKind, failedAt: number, tries: number, blockedUntil: number | null): number | null {
  if (kind === "context_overflow") return null;
  const gap = failedAt + backoff(tries + 1, V2_TIMES.continueAfter(), V2_TIMES.continueMax());
  if (kind !== "exhausted") return gap;
  const reset = (blockedUntil ?? failedAt) + V2_TIMES.afterReset();
  // The first try is at the reset. If that wasn't enough, the reset isn't known well.
  return tries === 0 ? reset : Math.max(reset, gap);
}
