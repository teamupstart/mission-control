import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ownedScriptCommand, resolveOwnedRuntime } from "../../../shared/owned-runtime.mjs";
import { geminiHookPath } from "../../config.ts";
import { currentOwnedRuntime } from "../../owned-runtime.ts";
import type { MissionMcpDescriptor } from "../../mission-mcp.ts";
import { GEMINI_SKIP_TRUST_FLAG, geminiMissionPolicyArgs } from "./acp-launch.ts";
import { prepareGeminiHomeOverlay } from "./home-overlay.ts";
import { geminiMissionServerProblem } from "./resident-mcp.ts";
import { GEMINI_HOOK_EVENTS } from "./hooks.ts";

export interface GeminiLaunchPreparation {
  args: string[];
  env: Record<string, string>;
  /** True when the Gemini hook bridge was found and wired into this launch's settings file. */
  instrumented: boolean;
  /** True when this launch registers Mission's MCP server for itself. */
  missionMcp: boolean;
}

/** What a terminal launch carries of Mission's: its MCP server and the operator's standing block. */
export interface GeminiTerminalMission {
  /** The checkout whose `.gemini/settings.json` policy paths the launch inherits. */
  cwd: string;
  /** Mission's MCP server for this launch, or null when it carries none. */
  descriptor: MissionMcpDescriptor | null;
  /** The composed standing-instruction block for the global memory file; empty for none. */
  standingInstructions: string;
  /**
   * This launch's session skill folder (`prepareSessionSkills`'s `directory`), carried in the
   * private home's `.gemini/skills`. Absent or null carries none.
   */
  sessionSkills?: string | null;
}

/**
 * What a TERMINAL launch adds to carry Mission's server, the operator's standing instructions and
 * the session's skill folder.
 *
 * Gemini CLI has no flag for an MCP server, for system text or for a skills folder, so all three
 * travel in the launch's private `GEMINI_CLI_HOME` (`home-overlay.ts`): the server in a copy of
 * the operator's settings, the block in the global `GEMINI.md`, the skills in its `.gemini/skills`.
 * A settings server starts only in a trusted folder, so `--skip-trust` trusts the workspace for
 * this process alone, as argv so a managed resume carries it too, and the Mission policy lets the
 * operator-input tools run. User skills need no trust, so skills alone add no argv. Nothing to
 * carry renders nothing. Throws when the overlay or the policy cannot be written; the launch is
 * refused.
 */
export function geminiTerminalMissionLaunch(
  input: GeminiTerminalMission & { stateHome: string; baseEnv?: NodeJS.ProcessEnv },
): { args: string[]; env: Record<string, string>; missionMcp: boolean } {
  const { descriptor } = input;
  const sessionSkills = input.sessionSkills ?? null;
  if (!descriptor && !input.standingInstructions.trim() && !sessionSkills) return { args: [], env: {}, missionMcp: false };
  if (descriptor) {
    const clash = geminiMissionServerProblem({ cwd: input.cwd, serverName: descriptor.serverName, env: input.baseEnv });
    if (clash) throw new Error(`Gemini CLI would not run Mission Control's own MCP server: ${clash}`);
  }
  const overlay = prepareGeminiHomeOverlay({
    stateHome: input.stateHome,
    standingInstructions: input.standingInstructions,
    mcpServers: descriptor
      ? { [descriptor.serverName]: { command: descriptor.command, args: descriptor.args, env: descriptor.env } }
      : undefined,
    sessionSkills,
    baseEnv: input.baseEnv,
  });
  const args = descriptor
    ? [GEMINI_SKIP_TRUST_FLAG, ...geminiMissionPolicyArgs({
        cwd: input.cwd,
        stateHome: input.stateHome,
        serverName: descriptor.serverName,
        baseEnv: input.baseEnv,
      })]
    : [];
  return { args, env: overlay.env, missionMcp: descriptor !== null };
}

export type GeminiHookRuntime = ReturnType<typeof resolveOwnedRuntime>;

export interface GeminiHookEntry {
  matcher: string;
  hooks: Array<{
    name: string;
    type: "command";
    command: string;
    timeout: number;
  }>;
}

/** Build the Gemini CLI `hooks` object wiring every Mission Control lifecycle event. */
export function buildGeminiHooksConfig(
  bridge: string,
  runtime: GeminiHookRuntime = resolveOwnedRuntime(currentOwnedRuntime()),
): Record<string, GeminiHookEntry[]> {
  const hooks: Record<string, GeminiHookEntry[]> = {};
  for (const event of GEMINI_HOOK_EVENTS) {
    const command = ownedScriptCommand(runtime, bridge, [event]);
    hooks[event] = [
      {
        matcher: "*",
        hooks: [
          {
            name: `mission-control-${event.toLowerCase()}`,
            type: "command",
            command,
            timeout: 5000,
          },
        ],
      },
    ];
  }
  return hooks;
}

function readExistingDefaults(path: string | undefined): Record<string, unknown> {
  if (!path) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Prepare launch-scoped Gemini CLI hook settings inside the launch's disposable `stateHome`.
 *
 * Uses `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` (the lowest-precedence baseline settings file)
 * rather than mutating `~/.gemini/settings.json` globally or overriding enterprise
 * `GEMINI_CLI_SYSTEM_SETTINGS_PATH`. Preserves any existing system defaults file if one
 * was already configured in `baseEnv`.
 *
 * Renders each hook command with `ownedScriptCommand` over the daemon's owned runtime so
 * packaged Electron sessions scope `ELECTRON_RUN_AS_NODE=1` to each hook invocation without
 * leaking it into the Gemini CLI process itself.
 *
 * Degrades cleanly to `{ args: [], env: {}, instrumented: false }` when the hook bridge
 * bundle is absent.
 */
export function prepareGeminiLaunch(
  stateHome: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  runtime: GeminiHookRuntime = resolveOwnedRuntime(currentOwnedRuntime()),
  /** Mission's server and standing block for this launch (`geminiTerminalMissionLaunch`). */
  mission: GeminiTerminalMission | null = null,
): GeminiLaunchPreparation {
  const carried = mission
    ? geminiTerminalMissionLaunch({ ...mission, stateHome, baseEnv })
    : { args: [] as string[], env: {} as Record<string, string>, missionMcp: false };
  const bridge = geminiHookPath();
  if (!existsSync(bridge)) {
    return { args: carried.args, env: carried.env, instrumented: false, missionMcp: carried.missionMcp };
  }
  const existing = readExistingDefaults(baseEnv.GEMINI_CLI_SYSTEM_DEFAULTS_PATH);
  const existingHooks =
    existing.hooks && typeof existing.hooks === "object" && !Array.isArray(existing.hooks)
      ? (existing.hooks as Record<string, unknown>)
      : {};
  const generated = buildGeminiHooksConfig(bridge, runtime);
  const mergedHooks: Record<string, unknown> = { ...existingHooks };
  for (const [event, entries] of Object.entries(generated)) {
    const prior = Array.isArray(existingHooks[event]) ? (existingHooks[event] as unknown[]) : [];
    mergedHooks[event] = [...prior, ...entries];
  }

  const settingsPath = join(stateHome, "gemini-system-defaults.json");
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(
    settingsPath,
    JSON.stringify({ ...existing, hooks: mergedHooks }, null, 2),
    "utf8",
  );
  return {
    args: carried.args,
    env: { GEMINI_CLI_SYSTEM_DEFAULTS_PATH: settingsPath, ...carried.env },
    instrumented: true,
    missionMcp: carried.missionMcp,
  };
}
