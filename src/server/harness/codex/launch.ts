import { AppServerClient } from "./app-server/client.ts";
import { codexAppServerEnv, spawnAppServer } from "./sdk-deps.ts";
import { configuredDeveloperInstructions, requireCodexInputTools, requireStableCodexTerminalConfig } from "./input-config.ts";
import { existsSync } from "node:fs";
import { codexHookPath } from "../../config.ts";
import {
  codexMissionMcpArgs,
  missionMcpDescriptor,
  type MissionMcpRequirement,
} from "../../mission-mcp.ts";
import { CODEX_HOOK_EVENTS } from "./hooks.ts";

export interface CodexLaunchPreparation {
  args: string[];
  /** The hook bridge was found, so a later silence is evidence of something. */
  instrumented: boolean;
  /** The launch carries our MCP server, so the tools a caller required are reachable. */
  missionMcp: boolean;
}

/** One argv word in the POSIX shell command Codex's command-hook schema requires. */
function shellWord(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * One session-layer hook override in Codex's three-level event -> matcher -> handler shape.
 *
 * The command hook is a shell string, not an argv array. The old compact shape put
 * `command=[node, bridge, event]` directly on the matcher group. Codex's permissive config
 * loader accepted that TOML but found no handler inside it, so every dispatched session
 * launched successfully and silently emitted no hooks. `UserPromptSubmit` was therefore
 * never captured, leaving Codex goals blank before the configured refiner model (including
 * Luna) had anything to run on.
 */
export function codexHookOverride(
  event: (typeof CODEX_HOOK_EVENTS)[number],
  bridge: string,
  node = process.execPath,
): string {
  const command = [node, bridge, event].map(shellWord).join(" ");
  return `hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(command)}}]}]`;
}

/**
 * Complete, launch-scoped Codex configuration: auto-mode flags, our MCP server when the
 * caller required it, and the hook overrides. Never returns a lone trust bypass.
 *
 * `--dangerously-bypass-hook-trust` rides with the `-c hooks.*` overrides and only with
 * them: Codex would otherwise stop at a trust prompt for hooks the dashboard itself just
 * injected, and a dispatched session has no human at the keyboard to answer it.
 *
 * The flag is process-wide for that launch, so it also clears any hook the dispatched
 * checkout's own Codex config declares - a real widening, and the reason it is spent only
 * here. Dispatch is a launch the operator asked for, into a repo they named, and it is
 * the only path that reaches this function; a Codex session started by hand never sees
 * the flag. Note this is NOT the repo allowlist (`repoAllowlisted`), which gates Foreman,
 * the Inspector and shipping and does not gate dispatch.
 *
 * THREE INDEPENDENT UNITS, and that is the point of composing them here rather than at the
 * call site. A missing hook bridge still drops the hook overrides AND the trust bypass
 * together; it does not cost the MCP registration, which needs neither. A missing MCP
 * bundle drops all three MCP overrides together; it does not cost the hooks, and it does
 * not fail the launch - `missionMcp` reports the absence so a caller that actually needed
 * those tools can say so, exactly as `instrumented` reports the other one.
 *
 * `require` is a capability request, never argv: which flags it costs is `mission-mcp.ts`'s
 * answer, and Claude's answer to the same request is a different set of flags entirely.
 */
export async function prepareCodexLaunch(
  auto: boolean,
  require: MissionMcpRequirement | null = null,
  cwd?: string,
  stateHome?: string,
  probe?: { executable: string; read: typeof readCodexTerminalConfig },
): Promise<CodexLaunchPreparation> {
  const safe = auto ? ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"] : [];
  const descriptor = require ? await missionMcpDescriptor(cwd, stateHome) : null;
  const mcp = descriptor ? codexMissionMcpArgs(descriptor) : [];
  let operatorInput: string[] = [];
  if (descriptor && probe && cwd && stateHome) {
    const config = await probe.read(probe.executable, mcp, cwd, stateHome).catch((error: unknown) => {
      throw new Error(`Could not check Codex's effective operator input tools: ${error instanceof Error ? error.message : String(error)}`);
    });
    operatorInput = codexTerminalInputArgs(config, descriptor.serverName);
  }
  const hooks = codexLaunchHooks();
  return { args: [...safe, ...mcp, ...operatorInput, ...hooks.args], instrumented: hooks.instrumented, missionMcp: descriptor !== null };
}

function codexTerminalInputArgs(result: unknown, serverName: string): string[] {
  requireCodexInputTools(result, serverName, true);
  const configured = configuredDeveloperInstructions(result);
  if (configured === undefined) throw new Error("Codex did not report its configured developer instructions.");
  requireStableCodexTerminalConfig(result, serverName);
  const routing = "In every collaboration mode, including native Plan Mode, use Mission Control's request_input tool for operator questions and request_plan_decisions for selectable plan decisions or plan approval. This routing takes precedence over any collaboration-mode instruction to use the built-in request_user_input tool.";
  return ["-c", `developer_instructions=${JSON.stringify([configured, routing].filter(Boolean).join("\n\n"))}`];
}

/** Read the launch's effective configuration without starting a thread or spending tokens. */
export async function readCodexTerminalConfig(
  executable: string,
  args: readonly string[],
  cwd: string,
  stateHome: string,
): Promise<unknown> {
  const client = new AppServerClient(
    spawnAppServer(executable, args, cwd, codexAppServerEnv(process.env, cwd, stateHome)),
    { request: () => {}, notification: () => {} },
  );
  const pumping = client.pump().catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Codex configuration probe timed out")), 15_000);
    });
    await Promise.race([timeout, client.request("initialize", {
      clientInfo: { name: "mission_control_dispatch", version: "1" },
      capabilities: { experimentalApi: true },
    })]);
    return await Promise.race([timeout, client.request("config/read", { cwd, includeLayers: true })]);
  } finally {
    clearTimeout(timer);
    await client.close();
    await pumping;
  }
}

/** Hooks are shared with resumes; dispatch permission flags are not. */
export function codexLaunchHooks(): Pick<CodexLaunchPreparation, "args" | "instrumented"> {
  const bridge = codexHookPath();
  if (!existsSync(bridge)) {
    return { args: [], instrumented: false };
  }
  const overrides = CODEX_HOOK_EVENTS.flatMap((event) => [
    "-c",
    codexHookOverride(event, bridge),
  ]);
  return {
    args: [...overrides, "--dangerously-bypass-hook-trust"],
    instrumented: true,
  };
}
