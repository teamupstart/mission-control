import { setTimeout as sleep } from "node:timers/promises";
import { createCheckGroupRecovery, type CheckGroupRecovery, type CheckProcessRegistry } from "./library.ts";
import type { ResultRow, V2Store } from "./store.ts";
import { V2_TIMES } from "./times.ts";

// Which process each Command runs as, in its row's `process_json`. It is written before the Command
// may start and cleared once its whole process group is gone, so whatever a daemon that died left
// behind is found and ended by the next one.

interface CommandProcess { pid: number; startTimeTicks: string }

export class V2Processes implements CheckProcessRegistry {
  private readonly recovery: CheckGroupRecovery;
  private readonly ending = new Map<string, Promise<boolean>>();
  private readonly stopping = new AbortController();

  constructor(private readonly store: V2Store, recovery?: CheckGroupRecovery) {
    this.recovery = recovery ?? createCheckGroupRecovery((rowId) => this.store.results.get(rowId)?.process as CommandProcess | null ?? null);
  }

  /** Called just before the Command is let go. Throwing here means that it never starts. */
  record(rowId: string, pid: number, startTimeTicks: string): void {
    const row = this.store.results.get(rowId);
    if (!row || row.state === "done") throw new Error("nothing waits for this Command any more");
    this.store.results.update(rowId, { process: { pid, startTimeTicks } satisfies CommandProcess });
  }

  clear(rowId: string): void {
    this.store.results.update(rowId, { process: null });
  }

  /** Whether something this row started may still be running. */
  recorded(rowId: string): boolean {
    return Boolean(this.store.results.get(rowId)?.process);
  }

  /**
   * End what this row's Command left running. False when that can't be confirmed after two minutes
   * of tries. Two callers share one attempt, so neither can end what the other starts next.
   */
  gone(rowId: string): Promise<boolean> {
    const running = this.ending.get(rowId);
    if (running) return running;
    const done = this.end(rowId).finally(() => this.ending.delete(rowId));
    this.ending.set(rowId, done);
    return done;
  }

  private async end(rowId: string): Promise<boolean> {
    // Not the wall clock: a computer that slept still gets its tries.
    const startedAt = performance.now();
    while (this.store.results.get(rowId)?.process) {
      if (await this.recovery(rowId).catch(() => "unknown" as const) === "empty") {
        this.clear(rowId);
        return true;
      }
      if (performance.now() - startedAt >= V2_TIMES.processLimit()) return false;
      try {
        await sleep(V2_TIMES.processRetry(), undefined, { signal: this.stopping.signal, ref: false });
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Everything a run left behind, except what its other Commands are running now. */
  async runGone(row: ResultRow): Promise<boolean> {
    const left = this.store.resultsOf(row.runId).filter((other) => other.process && (other.id === row.id || other.state === "done"));
    return (await Promise.all(left.map((other) => this.gone(other.id)))).every(Boolean);
  }

  /** Once at the daemon's start, also for runs that are over and whose Commands nobody starts again. */
  endLeftovers(): void {
    for (const row of this.store.results.all("process_json IS NOT NULL")) void this.gone(row.id);
  }

  /** Stop waiting. What is still there is tried again after the restart. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all(this.ending.values());
  }
}
