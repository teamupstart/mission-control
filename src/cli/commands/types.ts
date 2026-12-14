import type { CommandCompletion } from "../completion/types.ts";

/**
 * The shape every `mctl` command takes (spec 7.13). The registry in `index.ts` lists one
 * `CommandSpec` per command, and the phase that owns a command replaces its file's `command`
 * export without changing this shape.
 */

/**
 * The process-bound parts of a command that stays on screen. `main.ts` fills them from the real
 * process; a test passes fakes it can fire by hand, so no test sleeps or sends a signal.
 */
export interface WatchSeam {
  /** Aborts when the operator interrupts (Ctrl-C). The command restores the terminal and exits 0. */
  signal: AbortSignal;
  /** The terminal's size now; absent members mean no limit. */
  size: () => { columns?: number; rows?: number };
  /** Calls `listener` when the terminal is resized; returns the way to stop. */
  onResize: (listener: () => void) => () => void;
  /** Calls `tick` every `ms` until the returned function is called. */
  every: (ms: number, tick: () => void) => () => void;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** One line of a picker: what is chosen, and the detail that tells similar items apart. */
export interface PickItem {
  label: string;
  detail?: string;
}

/**
 * Asks the person to choose one item and answers its index, or `null` when they cancelled (Esc or
 * Ctrl-C). It draws on stderr and reads the terminal, so a command calls it only when stdin and
 * stdout are both terminals. Tests inject one that answers from a script.
 */
export type Picker = (prompt: string, items: readonly PickItem[]) => Promise<number | null>;

/**
 * What `mctl open` can do with a link on this machine. Tests inject one that records its calls; the
 * real one is `systemOpener`. Absent on `CliIo` means nothing can open a link, so the link is printed.
 */
export interface LinkOpener {
  /** True when the Mission Control desktop app is running on this machine. */
  desktopRunning: () => Promise<boolean>;
  /**
   * Hands the link to the running desktop app, carrying `ack` as a one-time word the app's window
   * posts back to its daemon. False when the app could not be asked; true only means it was asked,
   * so the caller waits for the word before it believes the app followed the link.
   */
  openInDesktop: (link: string, ack: string) => Promise<boolean>;
  /** False in a remote shell or with no display, where a browser would have nowhere to open. */
  canOpenBrowser: () => boolean;
  /** Opens the link in the default browser. False when the opener failed. */
  openInBrowser: (link: string) => Promise<boolean>;
}

/** Where a command writes and what it was started with, so tests drive it without a process. */
export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  /** True when stdin is a terminal (`mctl run` refuses without one). */
  stdinIsTty: boolean;
  /** True when stdout is a terminal. Absent reads as false: plain output, no colour. */
  stdoutIsTty?: boolean;
  /** True when stderr is a terminal. Absent reads as false: no spinner is drawn on a redirected stderr. */
  stderrIsTty?: boolean;
  /** The terminal's width in columns. Absent means no limit, as when stdout is a pipe. */
  columns?: number;
  /**
   * Resolves when stdout can take more output (at once when it is not backed up), or when `signal`
   * aborts. A command that streams JSON waits on it so a slow reader cannot make output pile up.
   */
  waitForDrain?: (signal: AbortSignal) => Promise<void>;
  /** The terminal's height in rows. Absent means no limit. */
  rows?: number;
  /** What a watching command needs from the process: Ctrl-C, resizes and timers. Tests inject their own. */
  watch?: WatchSeam;
  /** The clock, in epoch ms; `Date.now` when absent. Tests inject one so relative times are fixed. */
  now?: () => number;
  /** The picker a command with no target opens on a terminal. Absent means this process has none. */
  pick?: Picker;
  /** Asks one line on a terminal and answers it, or `null` when cancelled. Absent means this process cannot ask. */
  ask?: (question: string) => Promise<string | null>;
  /** Opens `$VISUAL` or `$EDITOR` on `initial` and answers what was saved, or `null` when it failed. Absent means this process has no editor. */
  edit?: (initial: string) => Promise<string | null>;
  /** Reads all of stdin as written. Absent means this process cannot read it. */
  readStdin?: () => Promise<string>;
  /** How long `mctl open` waits for the desktop app to acknowledge a link, in ms; 3000 when absent. */
  ackTimeoutMs?: number;
  /** How `mctl open` shows a link. Absent means nothing can open one. */
  opener?: LinkOpener;
  /** Waits `ms` milliseconds; a real timer when absent. Tests inject one that advances their clock instead. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Subscribes to the person's Ctrl-C while a command waits, and answers how to stop listening.
   * Absent means this process has no way to hear one, so a command waits to its end.
   */
  onInterrupt?: (handler: () => void) => () => void;
  /** Reads a text file; a relative path is the command's to resolve against `cwd`. Rejects when it cannot. */
  readFile?: (path: string) => Promise<string>;
  /** Writes `text` to a private temporary file and answers its path, or `null` when it cannot. Only a command that keeps a refused draft calls it. */
  saveDraft?: (text: string) => Promise<string | null>;
  /** The HTTP client a daemon-calling command uses; the global `fetch` when absent. Tests inject their own. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

/** The phase that fills a stub; the registry test pins it so no command is left unowned. */
export type CommandOwner = "P10" | "P13" | "P14" | "herdr";

export interface CommandSpec {
  name: string;
  summary: string;
  usage: string;
  /** Text printed under the summary by `mctl <command> --help`, such as install steps. Docs carry the same words. */
  details?: string;
  /** What tab completion offers after the command's name. Absent means the name alone. */
  completion?: CommandCompletion;
  owner: CommandOwner;
  /** True once the owning phase replaced the stub. */
  implemented: boolean;
  /** Runs the command with the arguments after its name and returns the exit code. */
  run: (args: readonly string[], io: CliIo) => Promise<number>;
}
