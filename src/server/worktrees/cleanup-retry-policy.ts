import type { CleanupRetry, CleanupTargetResult } from "@shared/worktree-automatic-cleanup.ts";

type Outcome = Pick<CleanupTargetResult, "outcome" | "reason">;

function temporary(target: Outcome) {
  return target.outcome === "failed" &&
    (target.reason === "contention" || target.reason === "gitBusy" || target.reason === "checkTimeout");
}

export function initialRetry(target: Outcome & { updatedAt: number }): CleanupRetry | null {
  if (!temporary(target)) return null;
  return {
    attempts: [{ at: target.updatedAt, reason: target.reason }], slot: 1, dueAt: target.updatedAt + 30_000,
    running: false, paused: false, stop: null,
  };
}

function finalDeadline(retry: CleanupRetry) {
  return retry.attempts[0]!.at + 120_000;
}

export function startRetry(retry: CleanupRetry, target: Outcome, now: number): CleanupRetry | null {
  if (retry.stop || retry.paused || retry.running || retry.dueAt === null ||
      !temporary(target) || retry.attempts.length > 2) return null;
  // Expire a missed first slot instead of catching up twice.
  return { ...retry, slot: now >= finalDeadline(retry) ? 2 : retry.slot, running: true, dueAt: null };
}

export function finishRetry(retry: CleanupRetry, result: Outcome, now: number): CleanupRetry {
  const attempts = [...retry.attempts, { at: now, reason: result.reason }];
  const finished = { ...retry, running: false, attempts };
  if (retry.stop) return finished;
  if (!temporary(result)) return { ...finished, stop: "settled" };
  const dueAt = finalDeadline(retry);
  if (retry.slot === 2 || now >= dueAt) return { ...finished, stop: "exhausted" };
  return { ...finished, slot: 2, dueAt };
}
