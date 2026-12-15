import type { WatchSeam } from "./commands/types.ts";

/**
 * The real timers of a `WatchSeam`. `main.ts` adds the process's interrupt and terminal size; a
 * command run without them (a library caller) gets a seam that never interrupts and never resizes.
 */
export function createWatchSeam(parts: Pick<WatchSeam, "signal" | "size" | "onResize">): WatchSeam {
  return {
    ...parts,
    every: (ms, tick) => {
      const timer = setInterval(tick, ms);
      return () => clearInterval(timer);
    },
    sleep: (ms, signal) => new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    }),
  };
}
