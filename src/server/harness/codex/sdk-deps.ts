import { constants as bufferConstants } from "node:buffer";
import type { NamedAgentEnvironment } from "../../executables/named-variable.ts";
import { spawnSdkChild } from "../../sdk/spawn-child.ts";
import type { SdkChildOwner } from "../types.ts";
import { StringDecoder } from "node:string_decoder";
import { locateExecutable } from "../../executables/locator.ts";
import { sdkSubprocessEnv } from "../claude/sdk-deps.ts";
import { readCodexAuthProblem } from "./auth.ts";
import { withAgentTraceContext, type AgentTraceContext } from "../../agent-trace-context.ts";
import { withWorkUnit } from "../../agent-work-unit.ts";
import type { AppServerTransport } from "./app-server/client.ts";

// The ONE module that starts a `codex app-server` process.
//
// Everything else in the Codex driver is written against `AppServerTransport`, so this file
// is where the protocol meets an actual subprocess - and a test never spawns one. It is
// deliberately thin: framing and JSON parsing live here because a scripted transport has
// neither, and nothing else does.

/**
 * Where the `codex` binary is, as an ABSOLUTE path this process has confirmed exists.
 *
 * The same resolution `resolveAgentBin("codex")` performs for a dispatched pane, done here
 * so an embedded session and a terminal one cannot end up on different builds - and so a
 * `MISSION_CODEX_BIN` pointing at a wrapper is honoured by both. Throws rather than
 * degrades, per `SdkSpec.launch`: there is no second Codex to fall back to, and a card that
 * looks dispatched while nothing is running is the outcome that rule exists to prevent.
 */
export async function codexExecutable(): Promise<string> {
  const executable = await locateExecutable("codex");
  if (!executable) throw new Error('agent binary "codex" not found in the executable environment');
  return executable.path;
}

/** How long to let a closing server finish before the process is killed outright. */
const CLOSE_GRACE_MS = 3000;

/**
 * Spawn `codex app-server` and hand back its frames.
 *
 * `args` are the launch-scoped `-c` overrides the caller assembled (our MCP registration
 * today) - config, never protocol, exactly as the terminal path spends them.
 *
 * ONE SERVER PER SESSION (C10). It buys crash isolation, so a wedged thread cannot take
 * every other embedded Codex card with it, and it is what makes the `-c` overrides
 * session-scoped at all: they are process-wide for the server they are given to, so a
 * shared server would put one dispatch's MCP registration inside every other one.
 */
export function spawnAppServer(
  executable: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
  owner?: SdkChildOwner,
): AppServerTransport {
  const child = spawnSdkChild(executable, ["app-server", ...args], {cwd, env}, owner);
  const failure: { error: Error | null } = { error: null };
  const fail = (err: Error): void => {
    failure.error ??= err;
    child.stdout?.destroy(failure.error);
  };
  child.on("error", fail);
  child.stdin?.on("error", fail);
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  let launching = !!owner;
  let diagnostic = "";
  async function* frames() {
    let pipeError: unknown;
    try {
      for await (const frame of readFrames(child, failure)) {
        launching = false;
        diagnostic = "";
        yield frame;
      }
    } catch (error) {
      // The initialize write can lose its pipe before the launcher's exit status arrives.
      if (!launching || (error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
      pipeError = error;
    }
    if (!launching) return;
    // A gated spawn can start the shell successfully and fail at exec. EOF can
    // precede its exit status. Bound this startup check if a live server lost stdout.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([closed, new Promise<void>(resolve => { timer = setTimeout(resolve, 500); })]);
    } finally { clearTimeout(timer); }
    if (child.exitCode !== null && child.exitCode !== 0) {
      // Only surface the classification and configured path. Vendor stderr can
      // contain private session details and shell error formats vary by platform.
      const missing = child.exitCode === 127 || /no such file|not found|bad interpreter/i.test(diagnostic);
      throw new Error(`Could not start Codex executable ${executable}: ${missing ? "executable or interpreter not found" : "execution refused"} (exit ${child.exitCode})`);
    }
    if (pipeError) throw pipeError;
  }
  // Read and discard: the server logs to stderr, and a pipe nobody drains fills its buffer
  // and blocks the process that is writing to it. Kept out of the daemon's own log because
  // it is per-turn tracing, not a fault report - a fault arrives as an `error` notification.
  child.stderr?.on("data", (chunk: Buffer) => {
    if (launching && diagnostic.length < 2048) diagnostic += chunk.subarray(0, 2048 - diagnostic.length).toString();
  });
  return {
    pid: child.pid ?? null,
    runtimeClosed: closed,
    send(frame) {
      if (!child.stdin || child.stdin.destroyed) {
        throw new Error("this session's app-server has closed its input");
      }
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    },
    frames: frames(),
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      // Closing stdin is the graceful stop: the server finishes what it is writing and
      // exits, which is what lets the rollout be flushed before anything else opens it.
      child.stdin?.end();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, CLOSE_GRACE_MS);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

/**
 * The longest single frame `readFrames` will assemble, in UTF-16 code units: the longest
 * string V8 can build at all. A frame past it cannot be held, so it is refused by name
 * instead of surfacing as the engine's bare `RangeError: Invalid string length`.
 */
const MAX_FRAME_CHARS = bufferConstants.MAX_STRING_LENGTH;

function codexOversizeFrame(mib: number): string {
  return (
    `the Codex app-server sent one message longer than ${mib} MiB, ` +
    "which is more than this daemon can hold as a single string. Resuming a thread answers with " +
    "the thread's whole history in one message, so a session whose history has grown this large " +
    "cannot be restored through that call."
  );
}

/**
 * The server's stdout as parsed frames: JSONL, one object per line.
 *
 * Hand-rolled rather than `readline` because the stream is not text this daemon owns: a
 * line is whatever arrives between `\n`s, and a chunk boundary can fall anywhere. An
 * unparseable line is SKIPPED rather than thrown - the server interleaves nothing on
 * stdout today, but a future banner there must not take a session down. Text after the
 * last `\n` is a frame that has not finished arriving, never a frame.
 *
 * COST. A frame can be enormous: `thread/resume` answers with the thread's whole history
 * in one line, tens or hundreds of megabytes for a long-lived session. The unfinished
 * line is therefore kept as the pieces that arrived, and only the NEW chunk is searched
 * for a newline. Appending each chunk to one string and searching all of it again made
 * the work grow with the square of the frame: measured, a 100 MB frame cost about 8
 * seconds of the daemon's main thread and a 200 MB one about 38, and every dashboard
 * request and every other session queued behind that while a restart restored sessions.
 *
 * `maxFrameChars` is a parameter only so a test can reach the ceiling without allocating it.
 */
export async function* readFrames(
  child: { stdout: NodeJS.ReadableStream | null },
  failure: { error: Error | null },
  maxFrameChars: number = MAX_FRAME_CHARS,
  /** The refusal for a frame past the ceiling, for a server other than Codex's. */
  oversize: (mib: number) => string = codexOversizeFrame,
  /**
   * Shown each non-blank line that is not JSON, before it is skipped. A server whose stray
   * line means something (Gemini CLI's login prompt) throws from here to end the stream.
   */
  onUnframed?: (line: string) => void,
): AsyncGenerator<unknown> {
  if (failure.error) throw failure.error;
  const stdout = child.stdout;
  if (!stdout) return;
  const decoder = new StringDecoder("utf8");
  const pieces: string[] = [];
  let held = 0;
  const hold = (piece: string): void => {
    held += piece.length;
    if (held > maxFrameChars) {
      throw new Error(oversize(Math.round(maxFrameChars / (1024 * 1024))));
    }
    pieces.push(piece);
  };
  for await (const chunk of stdout) {
    let text = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    let nl: number;
    while ((nl = text.indexOf("\n")) >= 0) {
      hold(text.slice(0, nl));
      text = text.slice(nl + 1);
      const line = (pieces.length === 1 ? pieces[0]! : pieces.join("")).trim();
      pieces.length = 0;
      held = 0;
      if (!line) continue;
      let frame: unknown;
      try {
        frame = JSON.parse(line) as unknown;
      } catch {
        // Not a frame. See above.
        onUnframed?.(line);
        continue;
      }
      yield frame;
    }
    if (text) hold(text);
  }
  if (failure.error) throw failure.error;
}

/** Everything the Codex driver reaches for outside itself. Tests replace the whole object. */
export interface CodexSdkDeps {
  /**
   * Start one connection. `args` are the launch-scoped `-c` config overrides. `codexHome` is a
   * resident run's private overlay home (`resident-home.ts`), set as this one server's
   * `CODEX_HOME`; every other launch keeps the operator's. `traceContext` is the session's W3C
   * parent, carried in the environment because `codex app-server` reads `TRACEPARENT` once at
   * startup and parents every request span that has no `trace` of its own under it. One server
   * per session makes that process-wide value session-scoped.
   */
  connect(
    args: readonly string[],
    cwd: string,
    stateHome?: string,
    options?: {
      childOwner?: SdkChildOwner;
      residentStateDir?: string;
      codexHome?: string;
      namedEnvironment?: NamedAgentEnvironment;
      traceContext?: AgentTraceContext | null;
      /** This session's work unit, or null. One server per session, so it is session-scoped. */
      workUnitId?: string | null;
    },
  ): Promise<AppServerTransport>;
  /**
   * Why Codex cannot authenticate right now, or null when it can or cannot tell
   * (`readCodexAuthProblem`). Asked before a resident launch, as Claude's `authProblem` is.
   * Absent, no check is made.
   */
  authProblem?(): Promise<string | null>;
}

/**
 * The app-server's environment: the shared SDK subprocess environment, carrying this
 * session's trace context and work unit and no other telemetry setting. `codex app-server`
 * puts the work unit on every request to an MCP server whose config maps a header to it
 * (`env_http_headers`), and hands it to a stdio server that lists it in `env_vars`.
 */
export function codexAppServerEnv(
  base: NodeJS.ProcessEnv,
  cwd: string,
  stateHome?: string,
  traceContext?: AgentTraceContext | null,
  workUnitId?: string | null,
  namedEnvironment?: NamedAgentEnvironment,
): Record<string, string | undefined> {
  return withWorkUnit(withAgentTraceContext(sdkSubprocessEnv(base, cwd, stateHome, namedEnvironment), traceContext), workUnitId);
}

export const defaultCodexSdkDeps: CodexSdkDeps = {
  async connect(args, cwd, stateHome, options) {
    // `sdkSubprocessEnv` for the reason it documents: a daemon started from a terminal
    // would otherwise hand its own `TMUX_PANE` down to every session it launches, and the
    // machine-installed hooks firing inside them would all key to that one card. Shared
    // with Claude's driver rather than restated, because it is a fact about the DAEMON's
    // environment, not about either harness.
    const env = codexAppServerEnv(process.env, cwd, stateHome, options?.traceContext, options?.workUnitId, options?.namedEnvironment);
    if (options?.residentStateDir) env.RESIDENT_STATE_DIR = options.residentStateDir;
    if (options?.codexHome) env.CODEX_HOME = options.codexHome;
    return spawnAppServer(await codexExecutable(), args, cwd, env, options?.childOwner);
  },
  async authProblem() {
    let executable: string;
    try { executable = await codexExecutable(); } catch { return null; }
    // Read against the operator's own Codex home, where `codex login` keeps its credentials.
    return readCodexAuthProblem(executable, sdkSubprocessEnv(process.env, process.cwd()));
  },
};
