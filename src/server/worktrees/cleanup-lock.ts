// A settings write must wait for any selective clean using the previous paths
// to exit. Queue at batch boundaries so a save can invalidate the next batch.
let tail: Promise<unknown> = Promise.resolve();

export function withWorktreeCleanupLock<T>(operation: () => T | Promise<T>): Promise<T> {
  const next = tail.then(operation);
  tail = next.then(() => undefined, () => undefined);
  return next;
}
