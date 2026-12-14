import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./index.ts";
import type { WatchSeam } from "./commands/types.ts";
import { createWatchSeam } from "./watch-seam.ts";
import { systemOpener } from "./open/system-opener.ts";
import { canPick, terminalPicker, type PickerStreams } from "./present/picker.ts";
import { editInEditor, editorCommand, terminalAsk } from "./present/prompt.ts";

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

// The picker reads keys from stdin and draws on stderr, so all three must be terminals.
const interactive = canPick({
  stdin: process.stdin.isTTY === true,
  stdout: process.stdout.isTTY === true,
  stderr: process.stderr.isTTY === true,
});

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

/** Resolves when stdout has drained (at once when it is not backed up) or `signal` aborts. */
function waitForDrain(signal: AbortSignal): Promise<void> {
  if (!process.stdout.writableNeedDrain || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = (): void => {
      process.stdout.off("drain", done);
      process.stdout.off("close", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    process.stdout.once("drain", done);
    process.stdout.once("close", done);
    signal.addEventListener("abort", done, { once: true });
  });
}

// A reader that closes the pipe (`mctl ls -w --json | head -n 1`) ends a watch quietly, which cancels
// its daemon subscription. For any other command the error keeps its default behavior.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE" && handlersInstalled) {
    interrupt.abort();
    return;
  }
  throw error;
});

process.exitCode = await runCli(process.argv.slice(2), {
  waitForDrain,
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  env: process.env,
  cwd: process.cwd(),
  stdinIsTty: process.stdin.isTTY === true,
  opener: systemOpener(process.env),
  // Listening is scoped to the wait that asks, so a command that never waits keeps the default Ctrl-C.
  onInterrupt: (handler) => {
    process.on("SIGINT", handler);
    return () => void process.off("SIGINT", handler);
  },
  readFile: (path) => readFile(path, "utf8"),
  saveDraft: async (text) => {
    try {
      const dir = await mkdtemp(join(tmpdir(), "mctl-draft-"));
      const file = join(dir, "TASK.md");
      await writeFile(file, text, { mode: 0o600 });
      return file;
    } catch {
      return null;
    }
  },
  ...(interactive
    ? { pick: terminalPicker({ stdin: process.stdin as unknown as PickerStreams["stdin"], stderr: (text) => void process.stderr.write(text), ...(process.stderr.columns > 0 ? { columns: process.stderr.columns } : {}) }) }
    : {}),
  ...(interactive ? { ask: terminalAsk({ stdin: process.stdin, stderr: process.stderr }) } : {}),
  ...(interactive && editorCommand(process.env) !== null ? { edit: (initial: string) => editInEditor(process.env, initial) } : {}),
  // Only a piped stdin is read to its end: a terminal has no end, and reading it would hang.
  ...(process.stdin.isTTY === true ? {} : { readStdin: readAllStdin }),
  stdoutIsTty: process.stdout.isTTY === true,
  stderrIsTty: process.stderr.isTTY === true,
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

// A watch stalled behind a reader that stopped reading must not keep the process alive after Ctrl-C.
if (handlersInstalled && process.stdout.writableNeedDrain) process.exit(process.exitCode ?? 0);
