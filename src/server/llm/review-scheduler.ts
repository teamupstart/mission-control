// One daemon-owned ceiling on tool-less REVIEW work, and the reason it is created rather
// than imported.
//
// Workflow already had a ceiling, but only half of one: `WorkflowEngine` gated its Persona
// attempts at three while context compaction called the provider outside that gate, so a
// dashboard capturing several submissions at once could exceed the number it was supposed
// to hold. Anything that later reviews evidence with a fresh, tool-less model call belongs
// under the same ceiling, or each subsystem's "three" quietly becomes nine.
//
// It is NOT module-global, and that is deliberate twice over. The Foreman is a SEPARATE
// PROCESS, so a module-level counter could not cap it even if it should - and it should not:
// its serial review queue has its own latency contract. The daemon's unrelated background
// jobs (titling, goal refresh, the away digest) keep their own limits for the same reason;
// they degrade differently and must not queue behind a 120s Persona call. So the daemon
// constructs exactly one of these at startup and injects it into the subsystems that share
// the budget, which also lets a test drive a scheduler it can observe.

export type ReviewPriority = "normal" | "capture";

export interface ReviewScheduleOptions {
  /** Withdraws an unstarted wait from the queue without claiming a slot. */
  signal?: AbortSignal;
}

/** Runs `fn` once the shared review budget has a slot. */
export type ReviewScheduler = <T>(
  fn: () => Promise<T>,
  priority?: ReviewPriority,
  options?: ReviewScheduleOptions,
) => Promise<T>;

/**
 * How many review calls the daemon runs at once.
 *
 * Three is what `WorkflowEngine` already enforced for Persona attempts; the change is that
 * compaction now counts against it too.
 */
export const DEFAULT_REVIEW_CONCURRENCY = 3;

export function createReviewScheduler(
  concurrency: number = DEFAULT_REVIEW_CONCURRENCY,
): ReviewScheduler {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("Review concurrency must be a positive integer");
  }

  let active = 0;
  const waiting: Record<ReviewPriority, Array<() => void>> = {
    capture: [],
    normal: [],
  };
  const admit = (): void => {
    while (active < concurrency) {
      const wake = waiting.capture.shift() ?? waiting.normal.shift();
      if (!wake) break;
      active++;
      wake();
    }
  };
  const take = (priority: ReviewPriority, signal?: AbortSignal): Promise<void> | null => {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Review wait aborted"));
    if (active < concurrency && waiting.capture.length === 0 && waiting.normal.length === 0) {
      active++;
      return null;
    }
    return new Promise<void>((resolve, reject) => {
      const queue = waiting[priority];
      const onAbort = (): void => {
        const index = queue.indexOf(wake);
        if (index === -1) return;
        queue.splice(index, 1);
        reject(signal?.reason ?? new Error("Review wait aborted"));
      };
      const wake = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      queue.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
      admit();
    });
  };
  const release = (): void => {
    active--;
    admit();
  };

  return async function schedule<T>(
    fn: () => Promise<T>,
    priority: ReviewPriority = "normal",
    options?: ReviewScheduleOptions,
  ): Promise<T> {
    const wait = take(priority, options?.signal);
    if (wait) await wait;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}
