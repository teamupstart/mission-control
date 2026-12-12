// The one signal merge tracking raises for the outcome ledger: `markWorkEpisodeMerged` in
// `src/server/db.ts` stamped a pull request merged. It has no imports, so the database module
// can raise it without an import cycle, and every caller of the stamp (the registry's four merge
// paths, and any later one) reaches the ledger without remembering to. Listeners run
// synchronously inside the stamp, so they must only queue work: `publish.ts` evaluates the
// lessons the pull request carried after the stamp's transaction has committed.

type Listener = (prUrl: string) => void;

const listeners = new Set<Listener>();

export function noteWorkEpisodeMerged(prUrl: string): void {
  for (const listener of listeners) {
    try {
      listener(prUrl);
    } catch (error) {
      console.warn("[outcome-ledger] a merge listener failed:", error);
    }
  }
}

export function onWorkEpisodeMerged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
