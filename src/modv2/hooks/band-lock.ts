/**
 * One band is above the prompt at a time, and each band's command closes the other before it opens. The
 * commands are async, so two presses that overlap would each close the other and then both open. Every
 * command that changes which band is open runs through this chain, one at a time, in the order pressed.
 */
let tail: Promise<unknown> = Promise.resolve();

export function exclusively<T>(run: () => Promise<T>): Promise<T> {
  const result = tail.then(run, run);
  tail = result.catch(() => undefined);
  return result;
}
