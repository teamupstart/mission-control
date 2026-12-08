import type { NamedAgentEnvironment } from "../../executables/named-variable.ts";
import { locateExecutable } from "../../executables/locator.ts";
import { spawnSdkChild } from "../../sdk/spawn-child.ts";
import { withAgentTraceContext, type AgentTraceContext } from "../../agent-trace-context.ts";
import { withWorkUnit } from "../../agent-work-unit.ts";
import { sdkSubprocessEnv } from "../claude/sdk-deps.ts";
import { readFrames } from "../codex/sdk-deps.ts";
import type { AppServerTransport } from "../codex/app-server/client.ts";
import type { SdkChildOwner } from "../types.ts";

// The ONE module that starts a `gemini --acp` process.
//
// Everything else in the Gemini driver is written against `AppServerTransport` - the same
// line-framed JSON-RPC 2.0 seam the Codex driver uses, because ACP over stdio IS line-framed
// JSON-RPC 2.0 - so a test hands in scripted frames and drives the real client and the real
// adapter with no `gemini` on the machine. This file is deliberately thin: spawning, framing
// and JSON parsing live here because a scripted transport has none of them.

/** How long a closing agent may take to flush its chat file before it is killed outright. */
const CLOSE_GRACE_MS = 3000;

/**
 * The `gemini` binary, as an ABSOLUTE path this process has confirmed exists.
 *
 * The same `ExecutableLocator` resolution a dispatched terminal Gemini session takes
 * (`MISSION_GEMINI_BIN` first), so an embedded and a terminal session can never run two
 * different installs - which matters here more than anywhere, because "continue in terminal"
 * reopens with `gemini --resume` the very chat file the embedded process wrote. Throws rather
 * than degrades, per `SdkSpec.launch`: there is no second Gemini CLI to fall back to.
 */
export async function geminiExecutable(): Promise<string> {
  const executable = await locateExecutable("gemini");
  if (!executable) throw new Error('agent binary "gemini" not found in the executable environment');
  return executable.path;
}

/**
 * Spawn `gemini --acp` and hand back its frames.
 *
 * `--acp` rather than `--experimental-acp`: Gemini CLI 0.72.1 documents the latter as the
 * deprecated spelling of the former (`gemini --help`). `args` are the remaining launch flags
 * the caller assembled - none in this phase.
 *
 * ONE AGENT PROCESS PER SESSION, for the reasons the Codex driver gives for one app-server per
 * session: crash isolation, and a process group the pause freezer can stop and continue as a
 * unit (`sdkDriverStoppable`).
 */
export function spawnAcpAgent(
  executable: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
  owner?: SdkChildOwner,
): AppServerTransport {
  const child = spawnSdkChild(executable, ["--acp", ...args], { cwd, env }, owner);
  const failure: { error: Error | null } = { error: null };
  const fail = (err: Error): void => {
    failure.error ??= err;
    child.stdout?.destroy(failure.error);
  };
  child.on("error", fail);
  child.stdin?.on("error", fail);
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let launching = true;
  let diagnostic = "";
  async function* frames(): AsyncGenerator<unknown> {
    try {
      for await (const frame of readFrames(child, failure, undefined, geminiOversizeFrame)) {
        launching = false;
        diagnostic = "";
        yield frame;
      }
    } catch (error) {
      if (!launching || (error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
    }
    if (!launching) return;
    // The agent never wrote a single frame. Wait briefly for its exit status so a missing
    // interpreter or a refused exec is reported as that, rather than as a bare EOF.
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([closed, new Promise<void>((resolve) => { timer = setTimeout(resolve, 500); })]);
    } finally {
      clearTimeout(timer);
    }
    if (child.exitCode !== null && child.exitCode !== 0) {
      // Only the classification and the configured path. Gemini CLI's stderr can carry
      // account and project details, and shells format exec failures differently.
      const missing = child.exitCode === 127 || /no such file|not found|bad interpreter/i.test(diagnostic);
      throw new Error(
        `Could not start Gemini CLI executable ${executable}: ${missing ? "executable or interpreter not found" : `it exited with status ${child.exitCode}`}`,
      );
    }
  }
  // Read and discard: Gemini CLI logs startup notices and per-request errors to stderr, and a
  // pipe nobody drains fills and blocks the writer. Faults reach the driver as JSON-RPC errors.
  child.stderr?.on("data", (chunk: Buffer) => {
    if (launching && diagnostic.length < 2048) diagnostic += chunk.subarray(0, 2048 - diagnostic.length).toString();
  });
  return {
    pid: child.pid ?? null,
    runtimeClosed: closed,
    send(frame) {
      if (!child.stdin || child.stdin.destroyed) throw new Error("this session's Gemini CLI has closed its input");
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    },
    frames: frames(),
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      // Closing stdin ends the ACP connection, which is Gemini CLI's own graceful stop: it
      // runs its exit cleanup and flushes the chat file `gemini --resume` reads back.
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

function geminiOversizeFrame(mib: number): string {
  return (
    `Gemini CLI sent one message longer than ${mib} MiB, which is more than this daemon can ` +
    "hold as a single string."
  );
}

/** Everything the Gemini driver reaches for outside itself. Tests replace the whole object. */
export interface GeminiSdkDeps {
  /** Start one `gemini --acp` connection in `cwd`. */
  connect(
    args: readonly string[],
    cwd: string,
    stateHome: string,
    options?: {
      childOwner?: SdkChildOwner;
      namedEnvironment?: NamedAgentEnvironment;
      traceContext?: AgentTraceContext | null;
      workUnitId?: string | null;
    },
  ): Promise<AppServerTransport>;
  /** How long `initialize` may take before the launch fails; `ACP_INITIALIZE_TIMEOUT_MS` when absent. */
  initializeTimeoutMs?: number;
}

/**
 * The agent's environment: the shared SDK subprocess environment (pane identity removed, so
 * machine-installed hooks firing inside it cannot key to the daemon's own terminal), this
 * session's trace context and work unit, and nothing else. Google credentials are whatever
 * the operator's environment and `~/.gemini` already hold - Mission Control adds none.
 */
export function geminiAcpEnv(
  base: NodeJS.ProcessEnv,
  cwd: string,
  stateHome: string,
  traceContext?: AgentTraceContext | null,
  workUnitId?: string | null,
  namedEnvironment?: NamedAgentEnvironment,
): Record<string, string | undefined> {
  return withWorkUnit(
    withAgentTraceContext(sdkSubprocessEnv(base, cwd, stateHome, namedEnvironment), traceContext),
    workUnitId,
  );
}

export const defaultGeminiSdkDeps: GeminiSdkDeps = {
  async connect(args, cwd, stateHome, options) {
    const env = geminiAcpEnv(
      process.env,
      cwd,
      stateHome,
      options?.traceContext,
      options?.workUnitId,
      options?.namedEnvironment,
    );
    return spawnAcpAgent(await geminiExecutable(), args, cwd, env, options?.childOwner);
  },
};
