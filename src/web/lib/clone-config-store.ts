import type { RepoCloneConfigView } from "@shared/repo-clone.ts";

/**
 * The clone folder, shared by every surface that draws it. The first-run card and Setup's Clone
 * folder row can be on screen together, and a folder saved in one must read as saved in the other
 * at once, so the answer lives in one store rather than in each component.
 *
 * Reads and saves can finish in either order. Every publish carries the revision that was current
 * when its request started, and an answer older than what is already published is dropped, so a
 * slow read that began before a save never puts the earlier folder back.
 */
export interface CloneConfigStore {
  /** The latest answer, or null until one lands. */
  get(): RepoCloneConfigView | null;
  /**
   * Why the first read failed, while there is still no answer to show; null otherwise. A failed
   * read of an answer already held is not surfaced: what is shown is still right.
   */
  getError(): string | null;
  subscribe(listener: () => void): () => void;
  /** Read it from the daemon (joining a read already in flight). */
  load(): Promise<void>;
  /** Save a folder. Resolves with the refusal sentence, or null when saved. */
  save(directory: string): Promise<string | null>;
  /** Forget the answer, so the next read starts fresh. */
  forget(): void;
}

export type CloneConfigAnswer = { ok: true; value: RepoCloneConfigView } | { ok: false; error: string };

export function createCloneConfigStore(io: {
  read(): Promise<CloneConfigAnswer>;
  save(directory: string): Promise<CloneConfigAnswer>;
}): CloneConfigStore {
  let current: RepoCloneConfigView | null = null;
  let failure: string | null = null;
  /** Advances on every publish and every forget; a request remembers the value it started at. */
  let revision = 0;
  let reading: Promise<void> | null = null;
  /**
   * The tail of the saves so far. A save starts only when the one before it has settled, so the
   * daemon applies them in the order they were made and the last one made is the one it keeps.
   * Letting them overlap would leave "what the daemon kept" up to which request it handled last,
   * and no choice of which response to show could be right.
   */
  let saving: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  function publish(value: RepoCloneConfigView): void {
    current = value;
    failure = null;
    revision += 1;
    notify();
  }

  return {
    get: () => current,
    getError: () => failure,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load() {
      if (reading) return reading;
      // A new attempt: whatever it said last time is cleared, so the surface reads "reading" again.
      if (failure !== null) {
        failure = null;
        notify();
      }
      const started = revision;
      const pending: Promise<void> = io
        .read()
        .then((answer) => {
          // Dropped when anything was published since this read began: that answer is newer.
          if (revision !== started) return;
          if (answer.ok) {
            publish(answer.value);
          } else if (current === null) {
            failure = answer.error;
            notify();
          }
        })
        .finally(() => {
          if (reading === pending) reading = null;
        });
      reading = pending;
      return pending;
    },
    async save(directory) {
      const run = saving.then(() => io.save(directory));
      saving = run.then(() => undefined, () => undefined);
      const answer = await run;
      if (!answer.ok) return answer.error;
      publish(answer.value);
      return null;
    },
    forget() {
      current = null;
      failure = null;
      reading = null;
      revision += 1;
      notify();
    },
  };
}
