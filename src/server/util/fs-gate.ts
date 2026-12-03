/** Thrown by a gated call that was stopped before it started. Read as `stopped`, never as a skip. */
export class CallStopped extends Error {
  constructor() { super("The shaping call stopped before this filesystem call started."); }
}

/**
 * Bounded admission with cancellable waiters.
 *
 * Node runs these calls on its shared worker pool, four threads by default, and a call already
 * running on a hung mount holds its thread until the mount answers. Admission caps that
 * pressure. A caller waits without holding a thread and gives up when its signal aborts.
 */
export class FsGate {
  private active = 0;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly capacity = 1) {}

  /**
   * Hold the gate until the returned release is called, for work that spans several calls. A
   * `signal` stopped while waiting, or before the gate is taken, throws `CallStopped` and takes
   * nothing. Release is idempotent.
   */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    // A stopped caller may have been the one a release woke. It passes the turn on before it
    // leaves, or the waiters behind it would wait on a gate nobody holds.
    const stop = (): never => {
      if (this.active < this.capacity) this.wakeOne();
      throw new CallStopped();
    };
    while (this.active >= this.capacity) {
      if (signal?.aborted) stop();
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.waiting.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        this.waiting.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
    if (signal?.aborted) stop();
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.wakeOne();
    };
  }

  /** Take one slot. A signal stopped before admission throws `CallStopped`. */
  async run<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await op();
    } finally {
      release();
    }
  }

  /** Whether the gate is held, for tests. */
  get held(): boolean { return this.active > 0; }

  /** Wake one waiter. It looks again, and waits again if another call took the gate first. */
  private wakeOne(): void {
    const [next] = this.waiting;
    next?.();
  }

  /** Calls waiting for the gate, for tests. */
  get queued(): number { return this.waiting.size; }
}
