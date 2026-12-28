import { CLEANUP_RETRY_SLOTS, type CleanupRetry, type CleanupTargetResult } from "@shared/worktree-automatic-cleanup.ts";

type Outcome = Pick<CleanupTargetResult, "outcome" | "reason">;
const delays: Record<CleanupRetry["slot"], number> = { 1: 30_000, 2: 120_000 };

function deadline(retry: CleanupRetry, slot: CleanupRetry["slot"]) {
  return retry.attempts[0]!.at + delays[slot];
}

function temporary(target: Outcome) {
  return target.outcome === "failed" &&
    (target.reason === "contention" || target.reason === "gitBusy" || target.reason === "checkTimeout");
}

export function initialRetry(target: Outcome & { updatedAt: number }): CleanupRetry | null {
  if (!temporary(target)) return null;
  return {
    attempts: [{ at: target.updatedAt, reason: target.reason }], slot: 1, dueAt: target.updatedAt + delays[1],
    running: false, paused: false, stop: null,
  };
}

export function stopRetry(retry: CleanupRetry, stop: NonNullable<CleanupRetry["stop"]>): CleanupRetry {
  // A claimed check still owns the checkout until it reports its result.
  return retry.stop ? retry : { ...retry, stop, dueAt: null, paused: false };
}

export function pauseRetry(retry: CleanupRetry): CleanupRetry {
  return retry.paused || retry.dueAt === null ? retry : { ...retry, paused: true };
}

export function resumeRetry(retry: CleanupRetry, current: boolean): CleanupRetry {
  if (!retry.paused) return retry;
  return current ? { ...retry, paused: false } : stopRetry(retry, "changed");
}

export function interruptRetry(retry: CleanupRetry): CleanupRetry {
  if (!retry.running) return retry;
  return { ...retry, running: false, paused: false, dueAt: null, stop: "interrupted" };
}

export function startRetry(retry: CleanupRetry, target: Outcome, now: number): CleanupRetry | null {
  if (retry.stop || retry.paused || retry.running || retry.dueAt === null ||
      !temporary(target) || retry.attempts.length > CLEANUP_RETRY_SLOTS.length) return null;
  // Expire a missed first slot instead of catching up twice.
  const slot = CLEANUP_RETRY_SLOTS.findLast(s => s > retry.slot && now >= deadline(retry, s));
  return { ...retry, slot: slot ?? retry.slot, running: true, dueAt: null };
}

export function finishRetry(retry: CleanupRetry, result: Outcome, now: number): CleanupRetry {
  if (!retry.running) return retry;
  const attempts = [...retry.attempts, { at: now, reason: result.reason }];
  const finished = { ...retry, running: false, attempts };
  if (retry.stop) return finished;
  if (!temporary(result)) return stopRetry(finished, "settled");
  const slot = CLEANUP_RETRY_SLOTS.find(s => s > retry.slot && now < deadline(retry, s));
  if (!slot) return stopRetry(finished, "exhausted");
  return { ...finished, slot, dueAt: deadline(retry, slot) };
}
