import type { TrustedFolderWriteResult, TrustedFoldersView } from "@shared/trusted-folders.ts";
import type { TrustedFoldersResult } from "./api.ts";

/** What Settings > Trust knows about the trusted folders right now. */
export interface TrustedFoldersSnapshot {
  /** The last good view, or null until a read answers. A failed read never clears it. */
  view: TrustedFoldersView | null;
  /** Why the newest read failed, or null once a read or a write answer lands. */
  error: string | null;
  /**
   * The view's `coveredRepos` are not known: the last write answered with
   * `repositoryScanError`, so its lists are empty because the scan could not run, not because
   * the folders cover nothing. Cleared by the next read that answers; a failed read keeps it.
   */
  coverageUnknown: boolean;
  /**
   * The allowlist contents (`deps.basis()`) the view was read against. The view tells folder
   * entries from repository entries only for those contents: when the page's allowlists hold
   * something else, an entry the view never saw could be a folder, so the view is stale until a
   * read started against the current contents answers. A failed read keeps the old basis.
   * Null when no read has vouched for the view against any contents: before the first read, and
   * after a write answer is adopted - the daemon answered it before whatever the page has seen
   * since, so it can be older than the lists the page now holds (another client may have trusted
   * a folder in between) and is never certified against them.
   */
  basis: string | null;
}

export interface TrustedFoldersController {
  /** Read `GET /api/trust/folders` now. A read started later supersedes this one. */
  read(): void;
  /**
   * Take a write's answer as the view, drawn at once, and read again straight away: the answer
   * carries no basis (`TrustedFoldersSnapshot.basis` is null), so the pane treats it as stale
   * until that read, sent against the lists as the page holds them, answers. Any read already
   * out is superseded. When the answer says its repository scan could not run
   * (`repositoryScanError`), its coverage is also unknown rather than empty.
   */
  adopt(view: TrustedFoldersView & { repositoryScanError?: string | null }): void;
  /**
   * Run `step` once every step queued before it has finished, and hold the queue until it
   * finishes. Every read-modify-write of the Foreman, Workflows and GitHub Inspector lists the
   * pane makes - a folder write, an add, a cell click, removing a row - runs as one step, so a
   * whole-list write can never land between another step's read and its write and drop what
   * that step wrote. Never call `write` or `exclusive` from inside a step: it would wait for the
   * step it is in.
   */
  exclusive<T>(step: () => Promise<T>): Promise<T>;
  /**
   * Send one trusted-folder write as an `exclusive` step and adopt its answer when it succeeds.
   * Each write answers with the whole folder view, so queued, every answer is adopted in the
   * order the writes reached the daemon. Resolves with the write's own result.
   */
  write(send: () => Promise<TrustedFoldersResult<TrustedFolderWriteResult>>): Promise<TrustedFoldersResult<TrustedFolderWriteResult>>;
  /** Stop: nothing is published after this. */
  dispose(): void;
}

/**
 * The state behind `useTrustedFolders`, free of React so its rules are unit-tested:
 *
 * - **Newest wins.** Each read and each adopted write answer takes the next generation, and a
 *   read's answer is applied only if nothing newer started since it was sent. A slow read sent
 *   before a write therefore cannot put a removed folder back, and an older read finishing after
 *   a newer one cannot replace it.
 * - **A failure keeps the last good view** and says why, so a missed read never draws the
 *   folders as gone. The next read that answers, or a write answer, clears the error.
 * - **One allowlist write at a time.** Folder writes and the pane's other allowlist writes share
 *   one queue (`exclusive`), so no write is made from a list another write has since changed.
 * - **Every view knows what it was read against** (`basis`), so the pane can tell when the
 *   allowlists have moved on from it.
 */
export function createTrustedFoldersController(deps: {
  read: () => Promise<TrustedFoldersResult<TrustedFoldersView>>;
  publish: (snapshot: TrustedFoldersSnapshot) => void;
  /** The page's allowlist contents right now; see `TrustedFoldersSnapshot.basis`. */
  basis?: () => string;
}): TrustedFoldersController {
  const basisNow = deps.basis ?? ((): string => "");
  let disposed = false;
  let generation = 0;
  let snapshot: TrustedFoldersSnapshot = { view: null, error: null, coverageUnknown: false, basis: null };
  /** The last step queued; the next one starts only once it has finished. */
  let queue: Promise<unknown> = Promise.resolve();

  const publish = (next: TrustedFoldersSnapshot): void => {
    snapshot = next;
    deps.publish(next);
  };

  const controller: TrustedFoldersController = {
    read() {
      if (disposed) return;
      const at = (generation += 1);
      const basis = basisNow();
      void deps.read().then((result) => {
        if (disposed || generation !== at) return;
        publish(result.ok
          ? {
            view: { folders: result.view.folders, indexManagedBy: result.view.indexManagedBy },
            error: null,
            coverageUnknown: false,
            basis,
          }
          : { ...snapshot, error: result.error });
      });
    },
    adopt(view) {
      if (disposed) return;
      generation += 1;
      publish({
        view: { folders: view.folders, indexManagedBy: view.indexManagedBy },
        error: null,
        coverageUnknown: Boolean(view.repositoryScanError),
        // Never vouched for: a delayed answer can describe the daemon before another client's
        // write that the page's lists already show. The read below is what certifies a view.
        basis: null,
      });
      controller.read();
    },
    exclusive(step) {
      const run = queue.then(step);
      queue = run.catch(() => undefined);
      return run;
    },
    write(send) {
      return controller.exclusive(async () => {
        const result = await send();
        if (result.ok) controller.adopt(result.view);
        return result;
      });
    },
    dispose() {
      disposed = true;
    },
  };
  return controller;
}
