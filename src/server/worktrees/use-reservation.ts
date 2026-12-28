import { pathContains } from "./occupancy.ts";
import { canonicalWorktreePath } from "./path.ts";

/**
 * One reservation or one noted use. `users` are where a session works: a launch or resume
 * cwd, a session's cwd or Git root, a hidden discovery's cwd, a checkout being dispatched.
 * `grants` are directories a session was explicitly given beyond its cwd, such as an SDK
 * session's additional directories.
 */
export interface WorktreeUse {
  users: readonly string[];
  grants: readonly string[];
}

const using = new Set<WorktreeUse>();
const cleaning = new Set<string[]>();
const listeners = new Set<(use: WorktreeUse) => void>();

export function worktreePathsOverlap(first: readonly string[], second: readonly string[]): boolean {
  return first.some((a) => second.some((b) => pathContains(a, b) || pathContains(b, a)));
}

/**
 * Does a session working at one of `users` use one of `checkouts`? Only when it works in the
 * checkout or below it. A cwd that merely CONTAINS checkouts - `/`, the home folder, the state
 * directory - is not a use of any of them: an agent the operator runs there would otherwise
 * hold every checkout on the machine for as long as it runs, and reset every retention window
 * each time one starts. A process there that does have a checkout open is still found, at
 * every proof, by the process occupancy scan.
 */
export function worktreeUsedBy(checkouts: readonly string[], users: readonly string[]): boolean {
  return checkouts.some((checkout) => users.some((user) => pathContains(checkout, user)));
}

/** A noted use touches these checkouts: a user inside one, or a grant overlapping one. */
export function worktreeUseTouches(use: WorktreeUse, checkouts: readonly string[]): boolean {
  return worktreeUsedBy(checkouts, use.users) || worktreePathsOverlap(checkouts, use.grants);
}

/** Retention's question: is a launch, resume or dispatch reserved in these checkouts right now? */
export function worktreeUseReservedIn(checkouts: readonly string[]): boolean {
  const canonical = checkouts.map(canonicalWorktreePath);
  return [...using].some((entry) => worktreeUseTouches(entry, canonical));
}

/**
 * Cleanup admission's question, deliberately symmetric: a removal refuses while any reserved
 * path overlaps its targets in either direction, so the destructive side stays the
 * conservative one.
 */
export function worktreeUseReserved(paths: readonly string[]): boolean {
  return [...using].some((entry) => worktreePathsOverlap([...entry.users, ...entry.grants], paths));
}

export function worktreeCleanupReserved(paths: readonly string[]): boolean {
  const canonical = paths.map(canonicalWorktreePath);
  return [...cleaning].some((entry) => worktreePathsOverlap(entry, canonical));
}

export function onWorktreeUse(listener: (use: WorktreeUse) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function noteWorktreeUse(users: readonly string[], grants: readonly string[] = []): void {
  if (!listeners.size || (!users.length && !grants.length)) return;
  const use = { users: users.map(canonicalWorktreePath), grants: grants.map(canonicalWorktreePath) };
  for (const listener of listeners) listener(use);
}

/** Admission is synchronous, before either side awaits an external provider. */
export function reserveWorktreeUse(users: readonly string[], grants: readonly string[] = []): Disposable | null {
  const use = { users: users.map(canonicalWorktreePath), grants: grants.map(canonicalWorktreePath) };
  if (worktreeCleanupReserved([...use.users, ...use.grants])) return null;
  noteWorktreeUse(use.users, use.grants);
  using.add(use);
  return { [Symbol.dispose]: () => { using.delete(use); } };
}

export function reserveWorktreeCleanup(paths: readonly string[]): Disposable | null {
  const canonical = paths.map(canonicalWorktreePath);
  if (worktreeUseReserved(canonical) || worktreeCleanupReserved(canonical)) return null;
  cleaning.add(canonical);
  return { [Symbol.dispose]: () => { cleaning.delete(canonical); } };
}

/** A live marker prevents competing force reviews of the same worktree generation.
 * The marker neither locks files nor prevents a new session from taking ownership. */
const reviews = new Map<string, { live: () => boolean; path?: string }>();

export function pauseCleanupRetries(generation: string, live: () => boolean, path?: string): Disposable | null {
  if (cleanupRetryPaused(generation)) return null;
  reviews.set(generation, { live, path });
  return { [Symbol.dispose]() { if (reviews.get(generation)?.live === live) reviews.delete(generation); } };
}

export function cleanupRetryPaused(generation: string): boolean {
  return reviews.get(generation)?.live() ?? false;
}

export function cleanupReviewOverlaps(paths: readonly string[]) {
  return [...reviews.values()].some(review => review.path && review.live() && worktreePathsOverlap(paths, [review.path]));
}
