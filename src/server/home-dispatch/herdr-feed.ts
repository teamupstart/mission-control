import type { HerdrTree } from "@shared/herdr-tree.ts";

export interface HerdrTreeFeedDeps {
  /** The tree as it is now. The feed stamps its own `seq` over whatever this carries. */
  build(): HerdrTree;
  /** Calls `listener` on any registry change, and returns how to stop. */
  subscribe(listener: () => void): () => void;
  /** How long a burst of changes settles before a waiting read looks again. */
  settleMs?: number;
}

const SETTLE_MS = 300;

/**
 * The tree's change counter and its long poll.
 *
 * A read with `since` is answered at once when the tree is not at that counter, and otherwise
 * waits for the tree to actually change, or for `waitMs`, and answers whatever it then is. The
 * counter moves only when the tree's content does: the registry emits constantly while agents work
 * (cost, activity), and a panel redraws on every answer, so a change the tree does not show must
 * not wake it. A restart starts the counter over, which a `since` from before it never equals, so
 * the first read after one answers at once.
 *
 * It listens to the registry only while a read is waiting, so with no panel open it costs nothing.
 */
export class HerdrTreeFeed {
  private seq = 0;
  private lastKey: string | null = null;
  private stop: (() => void) | null = null;
  private waiters = new Set<() => void>();
  private settle: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: HerdrTreeFeedDeps) {}

  /** The tree now, with the counter moved if its content changed since the last look. */
  current(): HerdrTree {
    const tree = this.deps.build();
    const key = JSON.stringify({ ...tree, seq: 0 });
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.seq += 1;
    }
    return { ...tree, seq: this.seq };
  }

  /** `since` absent reads once; present, it waits up to `waitMs` for the tree to move off that counter. */
  async read(since: number | undefined, waitMs: number): Promise<HerdrTree> {
    let tree = this.current();
    if (since === undefined) return tree;
    const deadline = Date.now() + waitMs;
    while (tree.seq === since) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await this.waitForRegistryChange(left);
      tree = this.current();
    }
    return tree;
  }

  dispose(): void {
    this.stop?.();
    this.stop = null;
    if (this.settle) clearTimeout(this.settle);
    this.settle = null;
    this.release();
  }

  private release(): void {
    const waiting = [...this.waiters];
    this.waiters.clear();
    for (const wake of waiting) wake();
  }

  private waitForRegistryChange(ms: number): Promise<void> {
    this.stop ??= this.deps.subscribe(() => this.onChange());
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.waiters.add(done);
    });
  }

  private onChange(): void {
    if (this.waiters.size === 0 || this.settle) return;
    this.settle = setTimeout(() => {
      this.settle = null;
      this.release();
    }, this.deps.settleMs ?? SETTLE_MS);
    this.settle.unref?.();
  }
}
