import type { RemovedWorktrees } from "@shared/storage-health.ts";

/**
 * The last reading of what automatic cleanup holds, for the storage aggregate. The aggregate is
 * built synchronously and often, and this reading lists directories, so it is taken only when
 * something that can change it did, and kept in between.
 */
export class RemovedWorktreesStatus {
  private last: RemovedWorktrees | null = null;
  private running: Promise<void> | null = null;
  private again = false;

  constructor(private readonly deps: {
    /** Whether the category is shown. Asked on every read, so turning the flag off hides it at once. */
    enabled: () => boolean;
    read: () => Promise<RemovedWorktrees | null>;
    changed: () => void;
  }) {}

  current(): RemovedWorktrees | null {
    return this.deps.enabled() ? this.last : null;
  }

  /** Read again. A call during a read makes one more follow it, so the last change is never missed. */
  refresh(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.readUntilSettled().finally(() => { this.running = null; });
    return this.running;
  }

  private async readUntilSettled(): Promise<void> {
    do {
      this.again = false;
      if (!this.deps.enabled()) {
        this.last = null;
        continue;
      }
      try {
        this.last = await this.deps.read();
      } catch (error) {
        // An unreadable holding area says nothing new: keep what was last known.
        console.warn("[mission-control] removed worktrees could not be read:", error);
        continue;
      }
      this.deps.changed();
    } while (this.again);
  }
}
