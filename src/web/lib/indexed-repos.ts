import type { RepoReadOutcome } from "./api.ts";
import { createRescanQueue } from "./rescan-queue.ts";

export interface IndexedRepos {
  /** The indexed repositories, or null until a read answers (and again after the index changes). */
  repos: string[] | null;
  /** Increases each time an answer changes `repos`, so a consumer can re-read what depends on it. */
  revision: number;
}

/** One repository read, as `fetchReposAnswer` ends it. */
export type IndexedReposRead = (rescan: boolean) => Promise<{ repos: string[]; outcome: RepoReadOutcome }>;

export interface IndexedReposController {
  /** The mount reads: the cached list and a rescan, both applied by the newest-scan rule. */
  readAll(): void;
  /** A rescan through the queue: sent now when idle, otherwise queued behind the one in flight. */
  rescan(): void;
  /** The window dropped its list (the indexed directories changed): back to loading, then read again. */
  dropped(): void;
  /** Stop: no answer is applied and no rescan is sent after this. */
  dispose(): void;
}

function sameList(a: readonly string[] | null, b: readonly string[]): boolean {
  return a !== null && a.length === b.length && a.every((repo, i) => repo === b[i]);
}

/**
 * The state behind `useIndexedRepos`, free of React and the window so its rules are unit-tested:
 *
 * - `revision` rises only when an answer changes the list; an identical answer keeps it.
 * - A `dropped` answer was sent for directories no longer indexed and is never applied.
 * - A read that failed with nothing held leaves "loading" while another read may still answer.
 * - After `dropped()` the list is null ("loading") until a read for the new index answers, or
 *   until every read out has settled without one, which shows the empty answer.
 *
 * Every rescan goes through one `createRescanQueue`, so bursts cannot stack walks and a trigger
 * during a walk is not lost.
 */
export function createIndexedReposController(deps: {
  read: IndexedReposRead;
  publish: (state: IndexedRepos) => void;
}): IndexedReposController {
  let disposed = false;
  let state: IndexedRepos = { repos: null, revision: 0 };
  /** The last list an answer applied, compared by content so an unchanged rescan keeps `revision`. */
  let answered: string[] | null = null;
  /** Reads out right now. */
  let pending = 0;

  const publish = (next: IndexedRepos): void => {
    state = next;
    deps.publish(next);
  };

  const read = async (rescan: boolean): Promise<void> => {
    pending += 1;
    let result: Awaited<ReturnType<IndexedReposRead>>;
    try {
      result = await deps.read(rescan);
    } finally {
      pending -= 1;
    }
    if (disposed) return;
    const { repos, outcome } = result;
    // Sent for directories that are no longer indexed: `dropped()` has already asked again, so the
    // list is never taken from it. When it is the last read to settle and the list is still
    // loading, every replacement read has failed already, so it ends "loading" the way the last
    // failed read would have (with the empty answer) rather than leaving it up until a focus.
    if (outcome === "dropped") {
      if (pending === 0 && state.repos === null) {
        answered = [];
        publish({ repos: [], revision: state.revision + 1 });
      }
      return;
    }
    // Failed with nothing held: leave "loading" while another read may still answer.
    if (outcome === "failed" && pending > 0) return;
    if (sameList(answered, repos)) return;
    answered = repos;
    publish({ repos, revision: state.revision + 1 });
  };

  const rescans = createRescanQueue(() => read(true));

  const readAll = (): void => {
    if (disposed) return;
    void read(false).catch(() => {});
    rescans.trigger();
  };

  return {
    readAll,
    rescan(): void {
      if (!disposed) rescans.trigger();
    },
    dropped(): void {
      if (disposed) return;
      // The held list names directories that may be gone: show "loading" until the new index answers.
      answered = null;
      if (state.repos !== null) publish({ ...state, repos: null });
      readAll();
    },
    dispose(): void {
      disposed = true;
      rescans.dispose();
    },
  };
}
