import { useSyncExternalStore } from "react";

/**
 * `repo_setup_changed`, as a per-repository revision a component can subscribe to
 * (`docs/repo-setup.md`). The event stream bumps a repository's revision; a reader of that
 * repository's setup view re-reads when it moves, and drops a read that started before the latest
 * bump. Nothing else in the browser acts on the event.
 */

const revisions = new Map<string, number>();
const listeners = new Set<() => void>();

/** Record a `repo_setup_changed` for one repository's main checkout root. */
export function noteRepoSetupChanged(repoRoot: string): void {
  revisions.set(repoRoot, (revisions.get(repoRoot) ?? 0) + 1);
  for (const listener of listeners) listener();
}

/** How many `repo_setup_changed` events this window has seen for a repository. */
export function repoSetupRevision(repoRoot: string): number {
  return revisions.get(repoRoot) ?? 0;
}

/** Call `listener` on every `repo_setup_changed`; returns the unsubscribe. */
export function subscribeRepoSetupChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A repository's revision, re-rendering the component whenever it moves. */
export function useRepoSetupRevision(repoRoot: string): number {
  const snapshot = () => repoSetupRevision(repoRoot);
  return useSyncExternalStore(subscribeRepoSetupChanged, snapshot, snapshot);
}
