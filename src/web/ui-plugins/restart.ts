import { useSyncExternalStore } from "react";

/**
 * Loading every plugin's page afresh.
 *
 * All plugin frames share one process, and a page stuck in a loop keeps that process busy even
 * after its frame is gone. So the desktop app ends the process, and every frame still on screen
 * is made again. A browser tab cannot do that: only closing the tab frees it.
 */

let generation = 0;
const listeners = new Set<() => void>();
let running: Promise<boolean> | null = null;
/** Stops hearing of restarts another window asked for. Set while this window has a frame. */
let unhear: (() => void) | undefined;

function restarted(): void {
  generation += 1;
  for (const listener of listeners) listener();
}

/** Whether this window can end a stuck page. A browser tab, and an older desktop app, cannot. */
export const canRestartPluginFrames = (): boolean => typeof window.missionDesktop?.restartPluginFrames === "function";

/** False when the stuck process is still there, and new frames would only join it. */
export function restartPluginFrames(): Promise<boolean> {
  return running ??= (async () => {
    try {
      const ended = await window.missionDesktop?.restartPluginFrames?.().catch(() => false) ?? false;
      if (ended) restarted();
      return ended;
    } finally {
      running = null;
    }
  })();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  unhear ??= window.missionDesktop?.onPluginFramesRestarted?.(restarted);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    unhear?.();
    unhear = undefined;
  };
};
/** How many restarts there have been. A frame older than the last one is already gone. */
export const pluginFrameGeneration = (): number => generation;
/** Part of every plugin frame's React key, so a restart makes a new frame. */
export const usePluginFrameGeneration = (): number => useSyncExternalStore(subscribe, pluginFrameGeneration, pluginFrameGeneration);
