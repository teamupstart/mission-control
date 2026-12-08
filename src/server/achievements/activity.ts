// A content-free "something an achievement may count just changed" signal, for the writes that
// raise no registry event of their own: the merge stamps in `db.ts` are the first.
//
// No imports and no state beyond its listeners, so the lowest-level writer can call it without
// depending on the tracker. The tracker subscribes while the Achievements flag is on, and a source
// re-reads its records on the next evaluation; a signal with nobody listening costs nothing.

const listeners = new Set<() => void>();

/** Announce a write a source may count. Call after the write commits, or inside its transaction. */
export function noteAchievementActivity(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn("[achievements] an activity listener failed:", error);
    }
  }
}

export function onAchievementActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
