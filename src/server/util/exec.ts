import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { refreshLoginShellPath } from "./path-env.ts";
import { executableLocator } from "../executables/locator.ts";
import { processLifetime } from "../platform/process-lifetime.ts";

/** Refresh the daemon's process PATH through the shared, cooldown-bounded shell probe. */
export async function refreshProcessPathFromLoginShell(
  options: { force?: boolean } = {},
): Promise<string> {
  const path = await refreshLoginShellPath(options);
  process.env.PATH = path;
  return path;
}

/**
 * Whether a BARE command name resolves on PATH - answered from the filesystem, never by
 * running anything.
 *
 * Lives beside `run` because it is the other half of one question: a caller that is about
 * to spawn `bin` wants to know whether spawning it can possibly work, and the cheap answer
 * is a handful of `existsSync` calls rather than a `fork` + `execve` that fails with
 * ENOENT. `binPresent` (`terminal/bin.ts`) is this walk with a `BinSpec`'s override and
 * candidate list in front of it; the "Open in" targets ask it directly, having neither.
 *
 * A `true` is not a promise the command will succeed - only that it is there to try.
 */
export function onPath(bin: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!bin || bin.includes("/")) return Boolean(bin) && existsSync(bin);
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir && existsSync(join(dir, bin))) return true;
  }
  return false;
}

/**
 * Resolve a command through the daemon-owned executable contract. Bare names use the same
 * ordered search path, executable-bit check, cache generation, and provenance rules as every
 * declared tool. Absolute paths are checked directly.
 *
 * A path containing a separator is not a PATH lookup at all - it names one file, so it is
 * answered from the filesystem, and null means "not there".
 */
export async function resolveBinPath(bin: string): Promise<string | null> {
  const resolved = await executableLocator.resolveCommand(bin);
  return resolved?.path ?? null;
}

/**
 * Whether `bin` is resolvable at all - `resolveBinPath` with the path discarded.
 *
 * Exported for callers that need the shared locator's answer without keeping the path.
 */
export async function hasBin(bin: string): Promise<boolean> {
  return (await resolveBinPath(bin)) !== null;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
  /** PID of the child that produced this completed result, when a child was spawned. */
  childPid?: number | null;
  /**
   * The child DIED rather than answering, so whether the command had any EFFECT is
   * unknown. A false value covers both a command-reported failure and a positive pre-spawn
   * refusal such as E2BIG, where no child existed and no effect was possible - a caller
   * writing to a remote has to be able to tell "it was refused" from "we never found out".
   *
   * Named for the conclusion rather than the cause on purpose. Our own `timeoutMs` is
   * one way to get here; the OOM killer, a container stop and an operator's `pkill` are
   * others, and they are indistinguishable from the caller's point of view because in
   * every one of them the command may well have completed its work first.
   *
   * REQUIRED, not optional, and that is the whole point. An optional boolean has a
   * default reading, and a default reading is a decision made by whoever forgot rather
   * than by whoever knew. For the one consumer whose mistake is public and irreversible
   * - the Inspector deciding whether a review it may already have published can be
   * re-planned - the safe direction is "assume it landed", which is the opposite of what
   * an absent `false` says. So every producer states it, including the hand-built stubs.
   */
  outcomeUnknown: boolean;
  /** stdout exceeded `maxBuffer`. Retrying the same command cannot produce less. */
  overflowed: boolean;
  /**
   * `run` killed the child because it reached `timeoutMs`. One of the causes behind
   * `outcomeUnknown`, kept apart so a message can say "timed out after 15 s" rather than
   * the "exit 1" a killed child's coerced code would print.
   *
   * Optional where `outcomeUnknown` is required: it only words a failure and never decides
   * one, so a stub that leaves it out loses a better message, never a safety check.
   */
  timedOut?: boolean;
  /** The signal that ended the child, ours at a timeout or anybody else's. Null when it exited. */
  signal?: string | null;
  /** The timeout the child ran under, so a timeout can be named with its length. */
  timeoutMs?: number;
  /**
   * The `cwd` this run asked for, when it did not exist and nothing was spawned.
   *
   * Node reports a missing working directory as `spawn <binary> ENOENT` - the same code
   * and message as a missing binary - so every caller that reads ENOENT as "not installed"
   * told an operator with the tool installed to go and install it. This is the fact those
   * classifiers check first. Absent on every other result, including hand-built stubs,
   * which model a process that ran.
   */
  missingCwd?: string;
}

/**
 * A call that never answered: killed, overflowed, no exit code, or no process at all, which is
 * how `run` reports a binary failing to start (not found, or refused by the kernel) alongside a
 * `code` of 1. Nothing it printed says anything about the question it was asked.
 */
export function runUnanswered(r: RunResult): boolean {
  return r.outcomeUnknown || r.overflowed || r.code === null || r.childPid === null;
}

/**
 * How a child that never reported its own exit ended: "timed out after 15 s" or "was killed
 * by SIGKILL". Null for a child that exited by itself, and for an overflow, which is a fact
 * about the output rather than about the child.
 */
export function unansweredOutcome(result: RunResult): string | null {
  if (result.overflowed) return null;
  if (result.timedOut) {
    return result.timeoutMs === undefined ? "timed out" : `timed out after ${seconds(result.timeoutMs)} s`;
  }
  if (result.signal) return `was killed by ${result.signal}`;
  return null;
}

/**
 * One failed command in words: "`<step>` timed out after 15 s", "`<step>` was killed by
 * SIGKILL", or "`<step>` failed: " and its stderr or exit code. A command that did not exit
 * never reads as "exit 1".
 */
export function describeCommandFailure(step: string, result: RunResult): string {
  const unanswered = unansweredOutcome(result);
  return unanswered
    ? `${step} ${unanswered}`
    : `${step} failed: ${result.stderr.trim() || `exit ${result.code}`}`;
}

/** The same words without a step, for a message that already names the command. */
export function commandFailureText(result: RunResult): string {
  return unansweredOutcome(result) ?? (result.stderr.trim() || `exit ${result.code}`);
}

function seconds(ms: number): number {
  return Math.round(ms / 100) / 10;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A result stubbed by a test or a caller that models only the three fields it cares
 * about. Fills in the two narrowing flags with "the command ran and reported this",
 * which is what a stub is asserting by having thought about neither.
 */
export function stubRun(partial: Pick<RunResult, "stdout" | "stderr" | "code">): RunResult {
  return { ...partial, outcomeUnknown: false, overflowed: false };
}

interface RunOptions {
  /**
   * Aborting sends the child SIGTERM and settles the call when that is delivered, which can be
   * before the child has exited. A caller that needs the child gone takes its handle from
   * `onSpawn`, as the pending repo-setup read does (`src/server/repo-setup/pending-view.ts`), so a
   * change to how `run` aborts must keep that caller in view.
   */
  signal?: AbortSignal;
  killSignal?: NodeJS.Signals;
  timeoutMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Preserve stdout bytes as a Latin-1 string for callers parsing filesystem names. */
  stdoutEncoding?: "latin1";
  /**
   * Text to write to the child's stdin.
   *
   * Exists so a JSON body can be piped rather than crammed onto a command line -
   * `gh api --input -` is the only sane way to POST a whole review with its inline
   * comments, and argv is both size-limited and the wrong place for text a model
   * wrote.
   */
  input?: string;
  /**
   * Bytes of stdout to buffer before the child is killed. Defaults to 8MB, which is
   * generous for the discovery commands this was written for and NOT generous for a
   * whole pull request diff - a regenerated lockfile or a vendored directory blows
   * past it, and the overflow surfaces as an ordinary non-zero exit that a caller
   * would otherwise retry forever.
   */
  maxBuffer?: number;
  /**
   * Called with the child's PID as soon as it exists, while it is still running. Lets a
   * caller account for its own children - the worktree occupancy scan must not mistake
   * this daemon's `git -C <slot>` for somebody working in that slot. The child's own handle
   * comes with it, for a caller that must end or await exactly that process rather than a pid.
   */
  onSpawn?: (pid: number, child: ChildProcess) => void;
  /** After executable lookup, immediately before starting the child. May refuse by throwing. */
  beforeSpawn?: () => void;
}

/**
 * Run a command and capture stdout. Never throws on a non-zero exit or a
 * missing binary - discovery must degrade gracefully when wezterm/tmux aren't
 * running. Callers inspect `code` / empty stdout instead.
 *
 * "Never throws" includes the argv being too big to spawn at all: see `E2BIG` below.
 */
export async function run(bin: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const start = await prepareRun(bin, args, opts);
  if (!start) {
    return {
      stdout: "",
      stderr: `executable "${bin}" was not found in the executable environment`,
      code: 1,
      childPid: null,
      outcomeUnknown: false,
      overflowed: false,
    };
  }
  return start(opts.onSpawn);
}

/** The returned operation starts the child synchronously on invocation and resolves when
 * it exits. All asynchronous lookup happens here, before the caller's final checks. */
export async function prepareRun(bin: string, args: string[], opts: RunOptions = {}): Promise<
  ((onSpawn?: (pid: number, child: ChildProcess) => void) => Promise<RunResult>) | null
> {
  const executable = await executableLocator.resolveCommand(bin, { env: opts.env, cwd: opts.cwd });
  if (!executable) return null;
  const resolved = executable.path;
  const timeoutMs = opts.timeoutMs ?? 4000;
  return (onSpawn = opts.onSpawn) => new Promise((resolve) => {
    opts.beforeSpawn?.();
    let child: ReturnType<typeof execFile>;
    let childPid: number | null = null;
    try {
      child = execFile(
        resolved,
        args,
        {
          timeout: timeoutMs,
          signal: opts.signal,
          killSignal: opts.killSignal,
          maxBuffer: opts.maxBuffer ?? 8 * 1024 * 1024,
          windowsHide: true,
          cwd: opts.cwd,
          env: executable.env,
          encoding: opts.stdoutEncoding ?? "utf8",
        },
        (err, stdout, stderr) => {
          if (opts.stdoutEncoding && stderr) stderr = Buffer.from(stderr, opts.stdoutEncoding).toString("utf8");
          const code =
            err && typeof (err as { code?: unknown }).code === "number"
              ? ((err as { code: number }).code as number)
              : err
                ? 1
                : 0;
          // An overflow otherwise arrives as a bare non-zero exit with the truncated
          // OUTPUT in stderr's place, which reads to a caller as "the command failed and
          // said this" - so it gets retried forever instead of recognised as too big to
          // buffer. Naming it is what lets a caller stop.
          const overflowed =
            !!err &&
            ((err as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
              /maxBuffer/i.test(err.message ?? ""));
          // Some pre-spawn failures arrive through this callback instead of throwing from
          // `execFile` (ENOENT is the common example). There is no child stderr in that
          // case, so preserve Node's error message just as the synchronous catch below
          // does. This also keeps E2BIG legible on runtimes that report it asynchronously.
          const spawnRefused =
            !!err &&
            typeof (err as { code?: unknown }).code === "string" &&
            !overflowed;
          // `killed` alone is not enough: Node sets it only when NODE killed the child,
          // so a process the OOM killer or an operator took out arrives with
          // `killed: false` and a `signal`, and would otherwise read as an ordinary
          // refusal. Every death-by-signal is the same conclusion - the command never
          // reported its own exit, so we do not know whether it did its work.
          const e = err as { code?: unknown; killed?: unknown; signal?: unknown } | null;
          const outcomeUnknown =
            !overflowed && !!err && (e?.killed === true || typeof e?.signal === "string" || (childPid !== null && e?.code === "ABORT_ERR"));
          // Node can kill the child for an overflow, an abort, or the timeout.
          const timedOut = outcomeUnknown && e?.killed === true && !opts.signal?.aborted;
          // Checked only after an ENOENT refusal, so the hot path pays no extra stat and the
          // answer describes the directory at the moment the spawn actually failed.
          const missingCwd =
            spawnRefused &&
            (err as { code?: unknown }).code === "ENOENT" &&
            opts.cwd !== undefined &&
            !isDirectory(opts.cwd)
              ? opts.cwd
              : undefined;
          resolve({
            stdout: stdout ?? "",
            stderr: overflowed
              ? (err.message ?? "maxBuffer exceeded")
              : missingCwd !== undefined
                ? `${bin} could not start because its working directory ${missingCwd} does not exist`
                : (stderr ?? "") || (spawnRefused ? err.message : ""),
            code,
            childPid,
            outcomeUnknown,
            overflowed,
            timedOut,
            signal: typeof e?.signal === "string" ? e.signal : null,
            timeoutMs,
            ...(missingCwd !== undefined ? { missingCwd } : {}),
          });
        },
      );
      childPid = child.pid ?? null;
      if (childPid !== null) onSpawn?.(childPid, child);
    } catch (err) {
      // `execFile` reports a non-existent binary through the CALLBACK, but an argv the
      // kernel will not take is thrown SYNCHRONOUSLY out of `spawn` - and a throw inside
      // this executor rejects the promise, which is the one thing this function promises
      // never to do. Measured: 3MB of argv on macOS (`ARG_MAX` 1MB) throws E2BIG here.
      //
      // Every payload we can pipe now goes to `input` instead, so this is the backstop for
      // the backends that have no stdin form (cmux's `rpc`, ghostty's `osascript -e`) and
      // for any argv nobody expected to grow. It resolves rather than rejects because a
      // caller reading `code` must not have to also hold a try/catch to find out that the
      // command was too big to run.
      //
      // `outcomeUnknown: false` is the load-bearing part, and it is a fact rather than a
      // default: the throw happened INSTEAD of a process, so nothing ran and nothing was
      // written. That is the one direction a caller may safely retry from - see the field's
      // own doc, and `injectPrompt`, which re-pastes only on a refusal it knows delivered
      // nothing.
      resolve({
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        code: 1,
        childPid: null,
        outcomeUnknown: false,
        overflowed: false,
      });
      return;
    }
    if (opts.input !== undefined) {
      // An unhandled `error` on stdin THROWS rather than rejecting, taking the caller's
      // process down instead of failing this one run - and a child that exits before
      // reading a large body (auth failure, bad flags) gives exactly that via EPIPE.
      // Swallowed because it isn't the diagnosis: the callback above still reports the
      // real exit code and stderr.
      child.stdin?.on("error", () => {});
      child.stdin?.end(opts.input);
    }
  });
}

export interface StreamingSpawnOptions {
  cwd?: string;
  /** Overlaid on the executable locator's environment; an `undefined` value removes the name. */
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  /** The whole run's budget; the process group is stopped when it passes. */
  timeoutMs: number;
  /** Called for every complete line, split on `\r` as well as `\n`: git redraws progress with `\r`. */
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
  /** Bytes of stdout kept in the result (the rest is dropped, never the child). Default 4 MiB. */
  maxStdoutBytes?: number;
}

export interface StreamingSpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  /** The last 64 KiB of stderr: enough to classify a failure, never the whole of a clone's progress. */
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  /** The executable could not be found or started; `stderr` says why. */
  notStarted: boolean;
}

const STDERR_TAIL_BYTES = 64 * 1024;
const GROUP_KILL_GRACE_MS = 3000;

/**
 * Run a command whose output matters while it runs: `run()` buffers everything until exit, which
 * cannot show a clone's progress or stop its children. Resolved through the same executable
 * locator and environment as `run()`. The child leads its own process group, and an abort or the
 * timeout stops the whole group - `gh repo clone` runs `git` as a child, and stopping only `gh`
 * would leave git writing into a folder the caller is about to remove. The group is also swept
 * after a normal exit, so nothing outlives the promise. Never rejects.
 */
export async function spawnStreaming(
  bin: string,
  args: string[],
  opts: StreamingSpawnOptions,
): Promise<StreamingSpawnResult> {
  const result = (partial: Partial<StreamingSpawnResult>): StreamingSpawnResult => ({
    code: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false, notStarted: false, ...partial,
  });
  if (opts.signal?.aborted) return result({ aborted: true });
  const executable = await executableLocator.resolveCommand(bin, { cwd: opts.cwd });
  if (!executable) {
    return result({ notStarted: true, stderr: `executable "${bin}" was not found in the executable environment` });
  }
  if (opts.signal?.aborted) return result({ aborted: true });
  const env: NodeJS.ProcessEnv = { ...executable.env, ...opts.env };
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];

  return new Promise<StreamingSpawnResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable.path, args, {
        ...processLifetime.treeRootOptions, cwd: opts.cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
    } catch (error) {
      resolve(result({ notStarted: true, stderr: error instanceof Error ? error.message : String(error) }));
      return;
    }
    const pid = child.pid;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let stdout = "";
    let stderr = "";
    const partial = { stdout: "", stderr: "" };
    const maxStdout = opts.maxStdoutBytes ?? 4 * 1024 * 1024;

    // SIGTERM first, so git can clean up after itself; the whole tree gets SIGKILL after a grace
    // period and again once the leader is gone, whatever it left behind.
    const terminateTree = () => {
      try {
        if (pid !== undefined) processLifetime.signalTree(pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        try { child.kill("SIGTERM"); } catch { /* already gone */ }
      }
    };
    let escalate: NodeJS.Timeout | null = null;
    const stop = () => {
      terminateTree();
      escalate ??= setTimeout(() => processLifetime.killTree(child), GROUP_KILL_GRACE_MS);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, opts.timeoutMs);
    const onAbort = () => { aborted = true; stop(); };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const feed = (stream: "stdout" | "stderr", chunk: string) => {
      if (stream === "stdout") {
        if (stdout.length < maxStdout) stdout += chunk;
      } else {
        stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES);
      }
      if (!opts.onLine) return;
      const lines = (partial[stream] + chunk).split(/[\r\n]/);
      partial[stream] = lines.pop() ?? "";
      for (const line of lines) if (line) opts.onLine(line, stream);
    };
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => feed("stdout", chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => feed("stderr", chunk));

    const finish = (partialResult: Partial<StreamingSpawnResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      opts.signal?.removeEventListener("abort", onAbort);
      // Whatever still holds the group after the leader is gone is swept before anyone removes
      // the folder it was writing to.
      processLifetime.killTree(child);
      for (const stream of ["stdout", "stderr"] as const) {
        if (opts.onLine && partial[stream]) opts.onLine(partial[stream], stream);
      }
      resolve(result({ stdout, stderr, timedOut, aborted, ...partialResult }));
    };
    child.on("error", (error) => finish({ notStarted: pid === undefined, stderr: stderr || error.message }));
    child.on("close", (code, signal) => finish({ code, signal }));
  });
}
