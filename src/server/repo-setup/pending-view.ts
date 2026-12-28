import type { RepoSetupView } from "@shared/repo-setup.ts";
import type { ChildProcess } from "node:child_process";
import { run } from "../util/exec.ts";
import { repoSetupView, type RepoSetupViewOptions } from "./state.ts";

// Owner: repository setup, phase 1 (`docs/repo-setup.md`). A Claude Code registration waits at most
// `REPO_SETUP_REGISTRATION_BUDGET_MS` for the setup view, because it is on the CLI's startup path.
// A view still running at that deadline is not aborted: it finishes here, and its result is kept
// for one read by the same session (`POST /dispatch/repo-setup/pending`) for a short lifetime. The
// read waits for the view to finish, up to `REPO_SETUP_PENDING_READ_WAIT_MS`: the mod reads once,
// so a view that is merely slow must still reach it.
//
// Everything the view started is stopped when the entry leaves: its lifetime ends (after any read
// still waiting on it), a read gives up at its cap, or the same session id is registered again. So
// no git call outlives the stored result, or the read that waited on it, beyond the bounded
// cleanup wait below (`REPO_SETUP_PENDING_STOP_WAIT_MS`: a child whose exit is not seen within it
// can remain when the read answers). The lifetime is the
// only bound on the number of entries: no count evicts an entry or refuses one, because every eligible session must get its
// one read, and a burst of registrations must not recreate the missing row. Each entry is one
// eligible session's first registration kept for 38 s, so the store holds only as many entries as
// sessions that started in that window. Concurrent views are deliberately not limited or shared (the
// operator's decision): a very large burst runs one check per session until each lifetime ends.

/**
 * How long the pending read waits for a view that is still running. The mod reads once and ends the
 * row on the answer, so this is the whole window a slow view has to reach it. It stays under the
 * mod's 10 s request deadline (`REQUEST_DEADLINE_MS` in `src/modv2/hooks/daemon.ts`) with room for
 * the request itself, so the read answers `{}` before the mod gives up on the daemon. A view's own
 * git calls may run longer (`GIT_TREE_TIMEOUT_MS` is 15 s each); past this the answer is `{}`.
 */
export const REPO_SETUP_PENDING_READ_WAIT_MS = 8_000;

/**
 * The most a read that answers without a view spends on the view's git children after the entry's
 * end aborted them: the time to exit on the abort, then SIGKILL through each child's own handle and
 * the exit that follows. A killed child normally exits within milliseconds; the bound matters
 * for one that does not (one that cannot exit, or is slow to, so it can remain when the read
 * answers), and keeps the read inside the mod's deadline (the cap plus this stays a second under
 * 10 s).
 */
export const REPO_SETUP_PENDING_STOP_WAIT_MS = 500;

/** How long after the deadline a read may begin and still be answered. Mod reads follow the registration at once; this is slack for a busy daemon. */
const REPO_SETUP_PENDING_READ_ARRIVAL_MS = 30_000;

/**
 * How long a view that missed the deadline may run, and its result be kept, after the deadline: the
 * window for a read to arrive plus the whole read wait. A read that began waiting also holds the
 * entry past this (`PendingView.readers`), so the lifetime itself never drops a result or stops
 * its git calls while a read waits on it. Other ends still apply: a read that reaches its cap ends
 * the entry whoever else waits, and a registration under the same session id replaces it.
 */
export const REPO_SETUP_PENDING_LIFETIME_MS = REPO_SETUP_PENDING_READ_ARRIVAL_MS + REPO_SETUP_PENDING_READ_WAIT_MS;

type ViewFunction = (repoRoot: string, options: RepoSetupViewOptions) => Promise<RepoSetupView>;

interface PendingView {
  repoRoot: string;
  /** Settles with the view, or null when it failed or was stopped. Never rejects. */
  done: Promise<RepoSetupView | null>;
  /** Settles when the entry leaves the store, so a read waiting on the view stops waiting. */
  gone: Promise<null>;
  /** Handles of the git children the view started that were not seen to finish on their own. */
  children: Set<ChildProcess>;
  /** Reads waiting on the view right now. The lifetime does not end the entry while any is. */
  readers: number;
  /** The lifetime ended while a read was waiting: the last read to leave ends the entry. */
  expired: boolean;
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
  const children = new Set<ChildProcess>();
  const done = view(repoRoot, { ...options, run: trackChildren(options.run ?? run, children, controller.signal), onChild: trackChild(children, controller.signal), signal: controller.signal }).catch(() => null);
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof LATE>((resolveDeadline) => {
    budgetTimer = setTimeout(() => resolveDeadline(LATE), budgetMs);
  });
  const first = await Promise.race([done, deadline]).finally(() => clearTimeout(budgetTimer));
  if (first !== LATE) return { pending: false, view: first };

  // A read that began waiting keeps the entry past its lifetime, for at most the read wait: the
  // read ends it (answered, or at its cap) and the last one to leave ends the entry.
  const lifetime = setTimeout(() => {
    if (entry.readers > 0) entry.expired = true;
    else dropPendingRepoSetupView(sessionId);
  }, lifetimeMs);
  lifetime.unref();
  let leave!: (value: null) => void;
  const gone = new Promise<null>((resolveGone) => { leave = resolveGone; });
  const entry: PendingView = {
    repoRoot,
    done,
    gone,
    children,
    readers: 0,
    expired: false,
    stop: () => {
      clearTimeout(lifetime);
      controller.abort();
      leave(null);
    },
  };
  pending.set(sessionId, entry);
  return { pending: true };
}

const CAP = Symbol("cap");

/**
 * `runner`, recording each git child's own handle until its call ends on its own. A call that ends
 * because the signal aborted keeps its handle: it settles when the abort is delivered, which can be
 * before the child has exited, and `stopped` waits for those. Handles, never pids: a handle can
 * only ever name its own process, so ending or awaiting one cannot reach a process that reused its
 * pid, and whether it has exited is a fact the handle reports.
 */
function trackChildren(runner: typeof run, children: Set<ChildProcess>, signal: AbortSignal): typeof run {
  return (bin, args, opts = {}) => {
    let child: ChildProcess | null = null;
    return runner(bin, args, {
      ...opts,
      onSpawn: (pid, spawned) => {
        child = spawned;
        children.add(spawned);
        opts.onSpawn?.(pid, spawned);
      },
    }).then((result) => {
      if (child !== null && !signal.aborted) children.delete(child);
      return result;
    });
  };
}

/**
 * Records the child of a git call the view starts outside `run` (the setup check's link blob read),
 * until it closes on its own while the signal is still live, as `trackChildren` does for `run`'s.
 */
function trackChild(children: Set<ChildProcess>, signal: AbortSignal): (child: ChildProcess) => void {
  return (child) => {
    children.add(child);
    child.once("close", () => {
      if (!signal.aborted) children.delete(child);
    });
  };
}

const hasExited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

/** The recorded children that have not exited, forgetting the ones that have. */
function liveChildren(entry: PendingView): ChildProcess[] {
  const live: ChildProcess[] = [];
  for (const child of entry.children) {
    if (hasExited(child)) entry.children.delete(child);
    else live.push(child);
  }
  return live;
}

/** Of the stop wait, how long a child gets to exit on the abort (SIGTERM) before it is sent SIGKILL. */
const REPO_SETUP_PENDING_KILL_AFTER_MS = 300;

/**
 * Resolves once the entry's view settled and every git child it started has exited, or after `ms`,
 * whichever is first. The entry's end aborted the children (SIGTERM); one still running
 * `REPO_SETUP_PENDING_KILL_AFTER_MS` later is sent SIGKILL through its own handle. The wait is
 * bounded because the read must answer inside the mod's deadline: a child that cannot exit within
 * `ms` even after SIGKILL (one in uninterruptible kernel sleep) is the one case the read cannot
 * outwait, and it answers anyway. Never rejects.
 */
async function stopped(entry: PendingView, ms: number): Promise<void> {
  const start = Date.now();
  const tick = () => new Promise((resolveTick) => setTimeout(resolveTick, 10));
  await settledWithin(entry.done, REPO_SETUP_PENDING_KILL_AFTER_MS);
  while (liveChildren(entry).length > 0 && Date.now() - start < REPO_SETUP_PENDING_KILL_AFTER_MS) await tick();
  for (const child of liveChildren(entry)) child.kill("SIGKILL");
  while (liveChildren(entry).length > 0 && Date.now() - start < ms) await tick();
}

/** Resolves when `promise` settles or after `ms`, whichever is first. Never rejects. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolveLimit) => {
    timer = setTimeout(resolveLimit, ms);
  });
  await Promise.race([promise.then(() => undefined, () => undefined), limit]);
  clearTimeout(timer);
}

/**
 * The view a session's registration left running, once it finishes, or null when the session has
 * no entry for `repoRoot`, the view failed or was stopped, or it is still running at the read wait
 * (`REPO_SETUP_PENDING_READ_WAIT_MS`). The wait is bounded by the view finishing, the entry
 * leaving, and that cap, whichever comes first.
 *
 * The read owns the view for as long as it waits. The lifetime does not end the entry under a read
 * (the last read to leave ends it instead), and a read that reaches its cap ends the entry itself,
 * whoever else waits on it. Every read that answers null for want of a view (its cap, a failed view,
 * or its entry leaving under it) ends the entry, which aborts the view's git children, and first
 * waits for them to exit (killing any that outlast the abort), for at most
 * `REPO_SETUP_PENDING_STOP_WAIT_MS` more. A child whose exit is not seen within that wait remains
 * when the read answers (the operator's decision: the read answers inside the mod's deadline). The mod reads
 * once, so an entry whose read gave up has no later reader.
 */
export async function readPendingRepoSetupView(sessionId: string, repoRoot: string): Promise<RepoSetupView | null> {
  const entry = pending.get(sessionId);
  if (!entry || entry.repoRoot !== repoRoot) return null;
  entry.readers += 1;
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = new Promise<typeof CAP>((resolveWait) => {
      timer = setTimeout(() => resolveWait(CAP), readWaitMs);
    });
    const view = await Promise.race([entry.done, entry.gone, wait]).finally(() => clearTimeout(timer));
    // A result that outlived its entry (it was dropped, or the session registered again) while
    // this read waited is not answered, even if the view settled anyway.
    const current = pending.get(sessionId) === entry;
    if (view !== CAP && view !== null) return current ? view : null;
    // No view to answer: the read's cap, the view failing, or the entry leaving under the read.
    // The entry ends here, whoever else waits on it (a second read is answered null at once, as
    // for any entry that leaves), which aborts the view's git children. Every such read answers after
    // those children have exited or the bounded stop wait ends, whichever is first.
    if (current) dropPendingRepoSetupView(sessionId);
    await stopped(entry, REPO_SETUP_PENDING_STOP_WAIT_MS);
    return null;
  } finally {
    entry.readers -= 1;
    if (entry.expired && entry.readers === 0 && pending.get(sessionId) === entry) dropPendingRepoSetupView(sessionId);
  }
}
