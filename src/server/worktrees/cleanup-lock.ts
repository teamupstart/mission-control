// A settings write waits for the active selective checkout or cleanup batch.
// Queue between commands so a save can invalidate the next mutation.
let tail: Promise<unknown> = Promise.resolve();

export function withWorktreeCleanupLock<T>(operation: () => T | Promise<T>): Promise<T> {
  const next = tail.then(operation);
  tail = next.then(() => undefined, () => undefined);
  return next;
}
