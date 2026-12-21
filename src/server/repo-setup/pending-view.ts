import type { RepoSetupView } from "@shared/repo-setup.ts";
import { repoSetupView, type RepoSetupViewOptions } from "./state.ts";

// Owner: repository setup, phase 1 (`docs/repo-setup.md`). A Claude Code registration waits at most
// `REPO_SETUP_REGISTRATION_BUDGET_MS` for the setup view, because it is on the CLI's startup path.
// A view still running at that deadline is not aborted: it finishes here, and its result is kept
// for one read by the same session (`POST /dispatch/repo-setup/pending`) for a short lifetime.
//
// Everything the view started is stopped when the entry leaves: its lifetime ends, or the same
// session id is registered again. So no git call outlives the stored result. The lifetime is the
// only bound: no count evicts an entry or refuses one, because every eligible session must get its
// one read, and a burst of registrations must not recreate the missing row. Each entry is one
// eligible session's first registration kept for 30 s, so the store holds only as many entries as
// sessions that started in that window. Concurrent views are deliberately not limited or shared (the
// operator's decision): a very large burst runs one check per session until each lifetime ends.

/** How long a view that missed the deadline may run, and its result be kept, after the deadline. */
export const REPO_SETUP_PENDING_LIFETIME_MS = 30_000;

/** How long the pending read waits for a view that is still running. */
export const REPO_SETUP_PENDING_READ_WAIT_MS = 3_000;

type ViewFunction = (repoRoot: string, options: RepoSetupViewOptions) => Promise<RepoSetupView>;

interface PendingView {
  repoRoot: string;
  /** Settles with the view, or null when it failed or was stopped. Never rejects. */
  done: Promise<RepoSetupView | null>;
  /** Settles when the entry leaves the store, so a read waiting on the view stops waiting. */
  gone: Promise<null>;
  /** Ends the entry's lifetime timer and every git call the view still has running. */
  stop: () => void;
}

const pending = new Map<string, PendingView>();

let lifetimeMs = REPO_SETUP_PENDING_LIFETIME_MS;
let readWaitMs = REPO_SETUP_PENDING_READ_WAIT_MS;

/** Replace the lifetime and read wait, or restore both with null. For tests of expiry and of a view that never finishes. */
export function setRepoSetupPendingTimingForTesting(timing: { lifetimeMs?: number; readWaitMs?: number } | null): void {
  lifetimeMs = timing?.lifetimeMs ?? REPO_SETUP_PENDING_LIFETIME_MS;
  readWaitMs = timing?.readWaitMs ?? REPO_SETUP_PENDING_READ_WAIT_MS;
}

/** Whether a session has a pending entry. For tests of what outlives a registration. */
export function hasPendingRepoSetupView(sessionId: string): boolean {
  return pending.has(sessionId);
}

/** Stop and forget a session's entry, if it has one. */
export function dropPendingRepoSetupView(sessionId: string): void {
  const entry = pending.get(sessionId);
  if (!entry) return;
  pending.delete(sessionId);
  entry.stop();
}

/** A registration's setup view: the finished view (null when it failed), or a view still running. */
export type RegistrationRepoSetupView = { pending: false; view: RepoSetupView | null } | { pending: true };

const LATE = Symbol("late");

/** The view's own options, and the function that computes it, which a test replaces to control when it finishes. */
export type RegistrationViewOptions = Omit<RepoSetupViewOptions, "signal"> & { view?: ViewFunction };

/**
 * The view for a session's first registration. Within `budgetMs` it answers the view itself, or
 * null when the check failed. Past it, it answers `{ pending: true }` and leaves the view running
 * under this session's id for `readPendingRepoSetupView`, stopped when its lifetime ends.
 */
export async function repoSetupViewOrPending(
  sessionId: string,
  repoRoot: string,
  budgetMs: number,
  { view = repoSetupView, ...options }: RegistrationViewOptions = {},
): Promise<RegistrationRepoSetupView> {
  dropPendingRepoSetupView(sessionId);
  const controller = new AbortController();
  const done = view(repoRoot, { ...options, signal: controller.signal }).catch(() => null);
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof LATE>((resolveDeadline) => {
    budgetTimer = setTimeout(() => resolveDeadline(LATE), budgetMs);
  });
  const first = await Promise.race([done, deadline]).finally(() => clearTimeout(budgetTimer));
  if (first !== LATE) return { pending: false, view: first };

  const lifetime = setTimeout(() => dropPendingRepoSetupView(sessionId), lifetimeMs);
  lifetime.unref();
  let leave!: (value: null) => void;
  const gone = new Promise<null>((resolveGone) => { leave = resolveGone; });
  const entry: PendingView = {
    repoRoot,
    done,
    gone,
    stop: () => {
      clearTimeout(lifetime);
      controller.abort();
      leave(null);
    },
  };
  pending.set(sessionId, entry);
  return { pending: true };
}

/**
 * The view a session's registration left running, once it finishes, or null when the session has
 * no entry for `repoRoot`, the view failed or was stopped, or it is still running after the read
 * wait. A read does not consume the entry, so a retried read gets the same answer until the
 * lifetime ends. A read in flight when its entry leaves the store answers null at once.
 */
export async function readPendingRepoSetupView(sessionId: string, repoRoot: string): Promise<RepoSetupView | null> {
  const entry = pending.get(sessionId);
  if (!entry || entry.repoRoot !== repoRoot) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<null>((resolveWait) => {
    timer = setTimeout(() => resolveWait(null), readWaitMs);
  });
  const view = await Promise.race([entry.done, entry.gone, wait]).finally(() => clearTimeout(timer));
  // A result that outlived its entry (the lifetime ended, or the session
  // registered again) while this read waited is not answered, even if the view settled anyway.
  return pending.get(sessionId) === entry ? view : null;
}
