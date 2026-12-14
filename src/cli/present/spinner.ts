import type { CliIo } from "../commands/types.ts";

/**
 * The one progress spinner a command draws while it waits on the daemon. It draws on stderr only,
 * and only when stdin and stdout are both terminals and the command is not printing JSON, so a
 * pipe, a script and `--json` never see an animation or an escape sequence. A command that waits
 * calls `startSpinner` once and `stop` when the wait ends.
 */

const FRAMES = ["|", "/", "-", "\\"];
const ESC = String.fromCharCode(27);
const FRAME_MS = 120;

export interface Spinner {
  /** Clears the line. Safe to call more than once. */
  stop: () => void;
}

/** Whether a spinner may be drawn: a terminal on both ends, and no JSON on stdout. */
export function mayDrawSpinner(io: Pick<CliIo, "stdinIsTty" | "stdoutIsTty" | "stderrIsTty" | "env">, json: boolean): boolean {
  // stderr is checked too: redirecting it to a file leaves the other two on the terminal.
  return !json && io.stdinIsTty && io.stdoutIsTty === true && io.stderrIsTty === true && io.env.TERM !== "dumb";
}

export function startSpinner(io: Pick<CliIo, "stderr" | "stdinIsTty" | "stdoutIsTty" | "stderrIsTty" | "env">, text: string, json: boolean): Spinner {
  if (!mayDrawSpinner(io, json)) return { stop: () => {} };
  let frame = 0;
  const draw = () => io.stderr("\r" + FRAMES[frame++ % FRAMES.length] + " " + text);
  draw();
  const timer = setInterval(draw, FRAME_MS);
  timer.unref();
  let stopped = false;
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      io.stderr("\r" + ESC + "[K");
    },
  };
}
