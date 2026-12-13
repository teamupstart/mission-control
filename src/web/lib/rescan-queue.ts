/**
 * At most one repository rescan in flight and at most one queued behind it.
 *
 * A trigger that lands while a rescan is in flight is never dropped: it queues one rescan,
 * sent the moment the in-flight one answers or fails. The queued one is the point - the walk
 * already running may have passed the folder a repository was just cloned into, and only a
 * rescan SENT after the clone is answered by a walk started after it (the daemon's
 * `listReposScan` with `rescan`). Any number of triggers during one in-flight rescan queue
 * exactly one, so a burst of focus and visibility events costs at most two walks.
 *
 * Pure of the browser: `send` is the rescan, so the rule is unit-tested without a window.
 */
export interface RescanQueue {
  /** Ask for a rescan: sent now when idle, otherwise queued behind the one in flight. */
  trigger(): void;
  /** Stop: a queued rescan is dropped, and nothing more is ever sent. */
  dispose(): void;
}

export function createRescanQueue(send: () => Promise<unknown>): RescanQueue {
  let inFlight = false;
  let queued = false;
  let disposed = false;

  const start = (): void => {
    inFlight = true;
    // Answered or failed alike: the slot is free, and a queued trigger goes out at once.
    void send().then(settle, settle);
  };

  const settle = (): void => {
    inFlight = false;
    if (disposed || !queued) return;
    queued = false;
    start();
  };

  return {
    trigger(): void {
      if (disposed) return;
      if (inFlight) queued = true;
      else start();
    },
    dispose(): void {
      disposed = true;
      queued = false;
    },
  };
}
