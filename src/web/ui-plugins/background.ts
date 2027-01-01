import { useSyncExternalStore } from "react";
import { restartPluginFrames } from "./restart.ts";

/**
 * Whether this window has given up on background work.
 *
 * Every plugin page shares one process, so one stuck background page stops them all, the page on
 * screen included, and nothing says which of them it was. So all background work stops together,
 * the process is ended, and the page on screen loads again without it. It stays stopped until the
 * operator chooses Try again, or opens Mission Control again.
 */

let stopped = false;
const listeners = new Set<() => void>();

function set(next: boolean): void {
  if (stopped === next) return;
  stopped = next;
  for (const listener of listeners) listener();
}

/** A background page stopped answering. */
export function stopPluginBackground(): void {
  set(true);
  void restartPluginFrames();
}

/** False when the stuck process is still there, and background work would only join it. */
export async function retryPluginBackground(): Promise<boolean> {
  if (!await restartPluginFrames()) return false;
  set(false);
  return true;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const read = (): boolean => stopped;
export const usePluginBackgroundStopped = (): boolean => useSyncExternalStore(subscribe, read, read);
