import { AsyncLocalStorage } from "node:async_hooks";

const delegatedAdmission = new AsyncLocalStorage<() => void>();

/** Attach daemon-granted admission to one operation in the separate worker process. */
export function withLiveRunAdmission<T>(assertAllowed: () => void, run: () => T): T {
  return delegatedAdmission.run(assertAllowed, run);
}

/** Process-owned admission window. Scheduler restarts never recreate its monotonic deadline. */
export class LiveRun {
  readonly deadline: number | null;
  private operations = 0;
  private draining = false;
  private closing = false;
  get shuttingDown(): boolean { return this.closing; }

  constructor(durationMs?: number, private readonly now = () => performance.now(), startedAt = now()) {
    this.deadline = durationMs === undefined ? null : startedAt + durationMs;
  }

  /** Close admission synchronously, then let tracked launches record their outcome
   * before the SDK supervisor shuts down. Stay within launchd's termination grace. */
  async drainForShutdown(graceMs = 5000): Promise<void> {
    this.closing = true;
    this.draining = true;
    const until = performance.now() + graceMs;
    while (this.operations && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
  }

  allowsStart(): boolean {
    if (this.deadline !== null && this.now() >= this.deadline) this.draining = true;
    return !this.draining;
  }

  assertCanStart(): void {
    if (!this.allowsStart()) throw new LiveRunDraining(this.closing);
    delegatedAdmission.getStore()?.();
  }

  get remainingMs(): number | null {
    return this.deadline === null ? null : Math.max(0, this.deadline - this.now());
  }

  /** Covers asynchronous preparation and result persistence, including deferred starts. */
  track(): Disposable {
    this.operations++;
    let released = false;
    return {
      [Symbol.dispose]: () => {
        if (!released) {
          released = true;
          this.operations--;
        }
      },
    };
  }

  get inFlight(): number { return this.operations; }
  get state(): "unbounded" | "live" | "draining" {
    return !this.allowsStart() ? "draining" : this.deadline === null ? "unbounded" : "live";
  }
}

export class LiveRunDraining extends Error {
  constructor(shuttingDown = liveRun.shuttingDown) {
    super(shuttingDown ? "Mission Control is shutting down. Retry after it reconnects."
      : "Mission Control is draining after its live duration; new work waits for the next startup.");
  }
}

/** Same composed h/m/s grammar and 30-day ceiling as Sardine Run's --duration. */
export function parseLiveDuration(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^(?:\d+h)?(?:\d+m)?(?:\d+s)?$/.test(value) || value.length === 0) {
    throw new Error("MISSION_LIVE_DURATION must use h/m/s units, for example 1h30m or 45s");
  }
  let ms = 0;
  for (const part of value.matchAll(/(\d+)([hms])/g)) {
    ms += Number(part[1]) * ({ h: 3_600_000, m: 60_000, s: 1_000 }[part[2] as "h" | "m" | "s"]);
  }
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 30 * 24 * 3_600_000) {
    throw new Error("MISSION_LIVE_DURATION must be positive and at most 30 days");
  }
  return ms;
}

export let liveRun = new LiveRun();
let configured = false;
/** Called once by the daemon entry point, never by a worker or scheduler. */
export function configureLiveRun(durationMs: number | undefined): void {
  if (configured) throw new Error("The instance live duration is already configured");
  configured = true;
  liveRun = new LiveRun(durationMs, () => process.uptime() * 1000, 0);
}

/** No timeout cancels work. The next observation includes normal completion and cleanup. */
export function watchLiveRun(
  run: LiveRun,
  busy: () => boolean,
  shutdown: () => void,
  log: (message: string) => void = console.log,
): () => void {
  if (run.deadline === null) return () => {};
  let announced = false;
  let requested = false;
  const timer = setInterval(() => {
    if (run.allowsStart() || requested) return;
    if (!announced) {
      announced = true;
      log("[mission-control] live duration expired; draining in-flight work, queued work is preserved");
    }
    if (run.inFlight === 0 && !busy()) {
      requested = true;
      clearInterval(timer);
      shutdown();
    }
  }, 100);
  return () => clearInterval(timer);
}
