/**
 * Install and Remove integrations, run one at a time in the order they were asked for.
 *
 * Install first asks the daemon for its feature flags, and that wait is long enough for a Remove
 * to be clicked during it. Run side by side, the Remove would finish first and the Install would
 * then put back what was just removed. Queued, each action starts only after the one before it
 * has finished, so the last one asked for is the one that holds.
 */
export interface IntegrationActions<Result> {
  install(): Promise<Result>;
  remove(): Promise<Result>;
}

export function serialIntegrationActions<Result>(actions: {
  install: () => Promise<Result>;
  remove: () => Promise<Result> | Result;
}): IntegrationActions<Result> {
  let last: Promise<unknown> = Promise.resolve();
  const queue = (action: () => Promise<Result> | Result): Promise<Result> => {
    const run = last.then(action);
    last = run.catch(() => {});
    return run;
  };
  return { install: () => queue(actions.install), remove: () => queue(actions.remove) };
}
