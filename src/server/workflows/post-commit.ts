// The Library managers' post-write effects, held until the write they follow has committed.
//
// A manager publishes its `*_upsert` events, refreshes workflow summaries and stops a replaced
// run's checks straight after its store write. That is right for a write that commits on its own.
// It is wrong for a write that joins a caller's transaction, which can still roll back: the
// dashboard would show a change the database never kept. Two callers need that:
//
// - the library tool's direct writes, which commit the write and its `workflow_library_write`
//   audit row together (`library-mcp.ts` `runWrite`);
// - an approved authoring card, which writes inside the review's resolve transaction
//   (`authoring-proposals.ts`).
//
// Each runs its write inside `holdingEffects`, and runs `release` only once the transaction has
// committed. Every effect a manager schedules through `afterCommit` meanwhile is queued, and is
// dropped if the write throws. Outside a hold, `afterCommit` runs the effect at once, so every
// other caller of a manager behaves exactly as before.
//
// Synchronous by construction: a hold covers one synchronous call, and nothing in it may await,
// so no other request's effects can land in the queue.

let held: Array<() => void> | null = null;

/** Run `effect` now, or after the write holding effects has committed. */
export function afterCommit(effect: () => void): void {
  if (held) held.push(effect);
  else effect();
}

/**
 * Run `write` with every effect it schedules held back. `release` runs them in order, and must be
 * called only after the enclosing transaction committed; a write that is rolled back simply never
 * calls it. Each hold keeps its own queue, so a trial write held inside another hold drops its
 * effects rather than handing them to the outer one.
 */
export function holdingEffects<T>(write: () => T): { result: T; release: () => void } {
  const outer = held;
  const queue: Array<() => void> = [];
  held = queue;
  try {
    const result = write();
    return {
      result,
      // The write has committed, so every effect still runs when one throws: a failed binding
      // publish must not skip the next one, or a replaced run's check stops. The first failure
      // is rethrown once the queue is done.
      release: () => {
        const failures: unknown[] = [];
        for (const effect of queue.splice(0)) {
          try {
            effect();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length > 0) throw failures[0];
      },
    };
  } finally {
    held = outer;
  }
}
