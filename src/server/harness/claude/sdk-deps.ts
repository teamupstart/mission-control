import { processLifetime } from "../../platform/process-lifetime.ts";
import type { NamedAgentEnvironment } from "../../executables/named-variable.ts";
import type { spawn } from "node:child_process";
import { spawnSdkChild } from "../../sdk/spawn-child.ts";
import { agentSubprocessEnv, dropTerminalIdentityEnv } from "../../agent-subprocess-env.ts";
import { locateExecutable } from "../../executables/locator.ts";
import { readClaudeAuthProblem } from "./auth-diagnosis.ts";
import type { ScriptedAgentLaunch } from "../types.ts";
import type {
  ClaudeSdkDeps,
  ClaudeSdkOneShotDeps,
  ClaudeSdkQuery,
} from "./sdk-types.ts";

// The ONE module that imports `@anthropic-ai/claude-agent-sdk`.
//
// Everything else in the driver is written against `ClaudeSdkDeps`, so this file is where
// the vendor's surface meets ours, and where a version bump that moves that surface fails
// to compile. It owns the vendor transport and its local child identity. Projection and
// session policy stay in `sdk.ts`, which a test drives on scripted frames with these
// deps replaced; the process-boundary test uses a real vendor query and a fake CLI.

/**
 * Where the `claude` binary is, as an ABSOLUTE path this process has confirmed exists.
 *
 * PINNED, rather than left to the SDK's own detection - which falls back to the native CLI
 * shipped inside the npm package. That is a different Claude Code build from the one the
 * operator logged in with and configured, so running it silently would make "which version
 * is this session" unanswerable from the dashboard, and would ignore a `MISSION_CLAUDE_BIN`
 * pointing at a wrapper. The resolution is the harness's own chain, so an embedded session
 * and a dispatched pane launch the same binary by construction.
 *
 * Throws rather than degrades, per `SdkSpec.launch`: a driver that cannot honour what it
 * was asked for must not leave a card that looks dispatched and is running something else.
 */
export async function claudeExecutable(): Promise<string> {
  const executable = await locateExecutable("claude");
  if (!executable) throw new Error('agent binary "claude" not found in the executable environment');
  return executable.path;
}

/**
 * The subprocess environment: `process.env` minus the daemon's OWN terminal identity.
 *
 * That subtraction is load-bearing rather than tidy. Machine-installed
 * `~/.claude/settings.json` hooks fire inside this subprocess exactly as they do in a pane,
 * and `harness-hook.mjs` reports inherited pane identity as the pane it believes it is
 * running in. A daemon started from a terminal would hand its own pane down to every
 * embedded session it launches, and `findSessionByEnv` prefers a pane key over every other
 * match - so every hook from every embedded session would land on whichever card holds the
 * daemon's terminal. Dropping pane identity makes those hooks fall through to their
 * session-id match, which is the truthful one for a session that has no pane at all.
 */
export function sdkSubprocessEnv(
  base: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  stateHome?: string,
  namedEnvironment?: NamedAgentEnvironment,
): Record<string, string | undefined> {
  const inherited = { ...base };
  for (const name of namedEnvironment?.missing ?? []) delete inherited[name];
  for (const name of namedEnvironment?.unread ?? []) delete inherited[name];
  const env = agentSubprocessEnv(inherited, { loopbackAccess: true, cwd, stateHome, extraEnv: namedEnvironment?.extraEnv });
  dropTerminalIdentityEnv(env);
  return env;
}

/**
 * Load the vendor package and start a query.
 *
 * Imported lazily - the bundle is several megabytes and a daemon whose operator never turns
 * the Agent SDK runtime on should not pay for it at boot, nor should the test suite pay for
 * it on every file that reaches the harness registry. esbuild still inlines it into
 * `dist/server/index.mjs`, so this resolves nothing at runtime in a packaged build.
 */
const FAILED_START_GRACE_MS = 3000;

type StartQueryParams =
  | Parameters<ClaudeSdkDeps["query"]>[0]
  | Parameters<ClaudeSdkOneShotDeps["query"]>[0];

async function startQuery(params: StartQueryParams): Promise<ClaudeSdkQuery> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  return startClaudeQuery(params, query);
}

/** What the SDK's local spawn hook was asked to run, or runs instead. */
export interface SdkSpawnCommand {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
}

/**
 * The command the SDK's local spawn hook runs: exactly what the SDK asked for, except for a
 * scripted player (the voice practice agent). That runs on the daemon's own binary with the
 * script first, because a `node` the SDK picked from PATH may not exist inside the packaged app.
 *
 * The SDK hands a `.mjs` CLI path to a runtime it chose, as `node [runtime flags] script ...`,
 * and any other path as the command itself. Both shapes keep only what follows the script, so
 * the script appears once and no SDK-chosen runtime flag reaches the daemon's binary.
 * `test/claude-sdk-process.test.ts` pins the shape the installed SDK actually produces.
 */
export function sdkSpawnCommand(
  requested: { command: string; args: readonly string[]; env: Record<string, string | undefined> },
  scripted: { script: string; runtime: ScriptedAgentLaunch["runtime"] } | undefined,
): SdkSpawnCommand {
  if (!scripted) return { command: requested.command, args: [...requested.args], env: requested.env };
  const at = requested.command === scripted.script ? -1 : requested.args.indexOf(scripted.script);
  return {
    command: scripted.runtime.command,
    args: [scripted.script, ...requested.args.slice(at + 1)],
    env: { ...requested.env, ...scripted.runtime.env },
  };
}

/** The vendor constructor receives the same tracked child-spawn boundary for every session. */
export async function startClaudeQuery(
  params: StartQueryParams,
  query: typeof import("@anthropic-ai/claude-agent-sdk").query,
): Promise<ClaudeSdkQuery> {
  type VendorParams = Parameters<typeof query>[0];
  type VendorOptions = NonNullable<VendorParams["options"]>;

  // Spread-and-assign rather than one blanket cast, so this line is what actually checks
  // the vendor's surface: `cwd`, `pathToClaudeCodeExecutable`, `env`, `model`, `effort`,
  // `permissionMode`, `allowDangerouslySkipPermissions`, `resume`, `settingSources`,
  // `abortController`, `tools`, `settings`, `maxTurns`, `maxBudgetUsd`, `outputFormat`,
  // `stderr` and `includePartialMessages` all have to still exist upstream, with types ours
  // satisfy, or this fails to compile - which is what makes this module, and not the driver,
  // the place an SDK bump lands.
  //
  // Four fields ARE cast, and each is a place we deliberately declined to re-declare a
  // vendor type. `hooks` and `mcpServers` are `Record<string, unknown>` in our shape so a
  // test fake can build one without forty message types behind it. `prompt` carries a
  // message `content` that is a union of the Anthropic SDK's own block types. And
  // `canUseTool` differs only in `updatedPermissions`, whose elements are OPAQUE to this
  // driver by design: we hand back the exact rule set the CLI suggested, never one we
  // composed, so modelling its variants here would be re-declaring a type we never read.
  let options: VendorOptions;
  if ("canUseTool" in params.options) {
    const { hooks, mcpServers, canUseTool, ...rest } = params.options;
    options = {
      ...rest,
      canUseTool: canUseTool as unknown as VendorOptions["canUseTool"],
      hooks: hooks as VendorOptions["hooks"],
      // `argv` keeps any operator-installed Claude Code working; SDK 0.3.333's `initialize` default needs 2.1.326.
      // Mission credentials reach MCP servers as owner-only file paths, never as argv values.
      ...(mcpServers ? { mcpServers: mcpServers as VendorOptions["mcpServers"], mcpServersDelivery: "argv" as const } : {}),
    };
  } else {
    // The one-shot surface has none of the four opaque fields above, so every option is
    // assigned directly and remains compiler-checked against the installed vendor.
    options = { ...params.options };
  }
  let recoveryProcessId: number | null = null;
  const children: { child: ReturnType<typeof spawn>; closed: Promise<void> }[] = [];
  const privateTurn = "persistSession" in params.options && params.options.persistSession === false;
  if ("canUseTool" in params.options || privateTurn) {
    // The vendor query deliberately exposes no PID. Its supported local-spawn seam
    // lets the owning driver supply exact lifetime evidence without guessing by cwd
    // or replacing the SDK's stdin, abort, or process-cleanup protocol.
    const scripted = "scriptedRuntime" in params ? params.scriptedRuntime : undefined;
    const script = params.options.pathToClaudeCodeExecutable;
    options.spawnClaudeCodeProcess = ({ command: executable, args, cwd, env, signal }) => {
      const launch = sdkSpawnCommand({ command: executable, args, env }, scripted && { script, runtime: scripted });
      const child = spawnSdkChild(launch.command, launch.args, privateTurn
        ? { ...processLifetime.treeRootOptions, cwd, env: launch.env, windowsHide: true }
        : { cwd, env: launch.env, signal, windowsHide: true }, "childOwner" in params ? params.childOwner : undefined);
      if (privateTurn) {
        const owner = params.options.abortController!.signal;
        const stop = () => processLifetime.killTree(child);
        owner.addEventListener("abort", stop, { once: true });
        child.once("exit", () => owner.removeEventListener("abort", stop));
        if (owner.aborted) stop();
      }
      recoveryProcessId = child.pid ?? null;
      children.push({ child, closed: new Promise<void>(resolve => child.once("close", () => resolve())) });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (data: string) => {
        options.stderr?.(data);
        if (["1", "true"].includes(env.DEBUG_CLAUDE_AGENT_SDK ?? "")) process.stderr.write(data);
      });
      return child;
    };
  }
  const allChildrenClosed = () => Promise.all(children.map(({ closed }) => closed)).then(() => {});
  params.assertCanStart?.();
  try {
    const started = query({
      prompt: params.prompt as VendorParams["prompt"],
      options,
    });
    Object.defineProperty(started, "recoveryProcessId", { get: () => recoveryProcessId });
    Object.defineProperty(started, "runtimeClosed", {
      get: () => children.length ? allChildrenClosed() : undefined,
    });
    return started as unknown as ClaudeSdkQuery;
  } catch (error) {
    const closed = allChildrenClosed();
    if ("onFailedStartClosure" in params) params.onFailedStartClosure?.(closed);
    for (const { child } of children) {
      // A helper can keep inherited output descriptors open after the owned child
      // exits. At that point the failed query has no consumer for these streams.
      const releasePipes = () => {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      if (child.exitCode !== null || child.signalCode !== null) releasePipes();
      else child.once("exit", releasePipes);
    }
    const signal = (name: NodeJS.Signals) => {
      for (const { child } of children) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        try { child.kill(name); } catch { /* A stop request supplies no closure proof. */ }
      }
    };
    signal("SIGTERM");
    const force = setTimeout(() => signal("SIGKILL"), FAILED_START_GRACE_MS);
    let deadline: NodeJS.Timeout | undefined;
    try {
      // The caller can report the construction failure even if the OS never
      // confirms termination. Only the original close promise supplies evidence.
      await Promise.race([closed, new Promise<void>(resolve => {
        deadline = setTimeout(resolve, FAILED_START_GRACE_MS * 2);
      })]);
    } finally {
      clearTimeout(force);
      clearTimeout(deadline);
    }
    throw error;
  }
}

/** A no-turn catalog probe uses the same pinned CLI and SDK transport as a session. */
export async function startClaudeModelQuery(params: {
  prompt: AsyncIterable<import("./sdk-types.ts").ClaudeSdkUserMessage>;
  options: {
    cwd: string;
    pathToClaudeCodeExecutable: string;
    env: Record<string, string | undefined>;
    settingSources: ("user" | "project" | "local")[];
    tools: string[];
    abortController: AbortController;
  };
}): Promise<{ supportedModels(): Promise<unknown> }> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  type VendorQuery = ReturnType<typeof query>;
  type CatalogControl = Pick<VendorQuery, "supportedModels">;
  const started = await startQuery(params);
  return started as ClaudeSdkQuery & CatalogControl;
}

/** What the shipped driver uses. Tests replace the whole object. */
export const defaultClaudeSdkDeps: ClaudeSdkDeps = {
  query: startQuery,
  executable: claudeExecutable,
  env: (cwd, stateHome, named) => sdkSubprocessEnv(process.env, cwd, stateHome, named),
  authProblem: readClaudeAuthProblem,
};

/** The same lazy vendor import and binary/env answers, narrowed for one fresh query. */
export const defaultClaudeSdkOneShotDeps: ClaudeSdkOneShotDeps = {
  query: startQuery,
  executable: claudeExecutable,
  env: (cwd) => sdkSubprocessEnv(process.env, cwd),
};
