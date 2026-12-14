import { runCli } from "./index.ts";
import type { WatchSeam } from "./commands/types.ts";
import { createWatchSeam } from "./watch-seam.ts";

/** The `mctl` entry point (`bin.mctl`, `npm run mctl`). All behavior lives in `index.ts`. */
const interrupt = new AbortController();
const SHOW_CURSOR = String.fromCharCode(27) + "[?25h" + String.fromCharCode(27) + "[?1049l";
/**
 * Installed only when a command reads the interrupt signal (a watching command does, at the start of
 * its watch). Every other command keeps Node's default: Ctrl-C and SIGTERM end it at once, with the
 * conventional signal exit status, and a later prompt command can own its own cancel (130).
 */
let handlersInstalled = false;
function interruptSignal(): AbortSignal {
  if (handlersInstalled) return interrupt.signal;
  handlersInstalled = true;
  for (const name of ["SIGINT", "SIGTERM"] as const) {
    process.on(name, () => {
      // The first Ctrl-C lets the watch restore the terminal and return; a second one is
      // impatience, so restore here and leave.
      if (interrupt.signal.aborted) {
        if (process.stdout.isTTY === true) process.stdout.write(SHOW_CURSOR);
        process.exit(0);
      }
      interrupt.abort();
    });
  }
  return interrupt.signal;
}

/** The same seam, but the process handlers are installed only when its `signal` is first read. */
function withLazySignal(seam: WatchSeam): WatchSeam {
  return { ...seam, get signal() { return interruptSignal(); } };
}

process.exitCode = await runCli(process.argv.slice(2), {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  env: process.env,
  cwd: process.cwd(),
  stdinIsTty: process.stdin.isTTY === true,
  stdoutIsTty: process.stdout.isTTY === true,
  ...(process.stdout.isTTY === true && process.stdout.columns > 0 ? { columns: process.stdout.columns } : {}),
  ...(process.stdout.isTTY === true && process.stdout.rows > 0 ? { rows: process.stdout.rows } : {}),
  watch: withLazySignal(createWatchSeam({
    signal: interrupt.signal,
    size: () => (process.stdout.isTTY === true
      ? { ...(process.stdout.columns > 0 ? { columns: process.stdout.columns } : {}), ...(process.stdout.rows > 0 ? { rows: process.stdout.rows } : {}) }
      : {}),
    onResize: (listener) => {
      process.stdout.on("resize", listener);
      return () => void process.stdout.off("resize", listener);
    },
  })),
});
