import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import type { ResidentMcpEntry } from "../types.ts";
import type { AcpMcpServer } from "./acp-protocol.ts";

// A Resident's pinned MCP set on Gemini CLI: `HARNESS_CAPABILITIES.gemini.mcpSelection`,
// mechanism `gemini-home-overlay`.
//
// Measured against `@google/gemini-cli@0.72.1` (`scripts/probe-resident-mcp.ts`):
//
//  - ACP `session/new` takes stdio, HTTP and SSE servers (`initialize` advertises the remote
//    transports in `mcpCapabilities`), and Gemini CLI starts them beside the servers its
//    settings layers declare.
//  - `--allowed-mcp-server-names` keeps every server whose NAME it does not list from starting,
//    whichever layer declares it, and replaces any `mcp.allowed` / `mcp.excluded` setting.
//  - It matches by name alone: a settings server sharing a pinned server's name starts BESIDE
//    the copy passed in `session/new`.
//
// So the exact set is three moves. The launch's private home (`home-overlay.ts`) declares none
// of the operator's user-scope servers and links none of the extensions; the allowlist names
// Mission's server and the pinned set; and a launch where a layer the overlay cannot remove -
// the workspace's `.gemini/settings.json`, the system settings or system defaults - declares
// one of those names is refused here, before anything starts.

/** The pinned entries as `session/new` takes them. Launcher entries are stdio by construction. */
export function geminiResidentAcpServers(entries: readonly ResidentMcpEntry[]): AcpMcpServer[] {
  return entries.map((entry): AcpMcpServer => {
    if (entry.shape === "http") {
      return {
        type: entry.transport,
        name: entry.name,
        url: entry.url,
        headers: Object.entries(entry.headers).map(([name, value]) => ({ name, value })),
      };
    }
    return {
      name: entry.name,
      command: entry.command,
      args: [...entry.args],
      env: Object.entries(entry.env).map(([name, value]) => ({ name, value })),
    };
  });
}

/** The remote transports a pinned set needs that this Gemini CLI did not advertise, by name. */
export function geminiUnsupportedRemoteServers(
  entries: readonly ResidentMcpEntry[],
  capabilities: { http?: boolean; sse?: boolean } | undefined,
): string[] {
  return entries
    .filter((entry) => entry.shape === "http" && capabilities?.[entry.transport] !== true)
    .map((entry) => entry.name);
}

/**
 * Why Gemini CLI could not name this server in `--allowed-mcp-server-names`, or null. The flag
 * is one comma-separated value, so a comma splits the name in two, and whitespace at either end
 * does not survive the round trip to an exact match. Anything else, `foo.bar` included, is a
 * name the allowlist carries as written.
 */
export function geminiServerNameProblem(name: string): string | null {
  if (name.includes(",")) return "its name contains a comma, which Gemini CLI's server allowlist cannot carry";
  if (name !== name.trim()) return "its name starts or ends with whitespace, which Gemini CLI's server allowlist cannot match";
  return null;
}

/**
 * `--allowed-mcp-server-names`, which Gemini CLI splits on commas. The catalog lists a name
 * `geminiServerNameProblem` refuses as unavailable, so one reaching here is a defect, and
 * Mission's own name is fixed.
 */
export function geminiResidentAllowlistArgs(missionServer: string | null, names: readonly string[]): string[] {
  const allowed = [...new Set([...(missionServer ? [missionServer] : []), ...names])];
  const refused = allowed.find((name) => geminiServerNameProblem(name) !== null);
  if (refused !== undefined) throw new Error(`the MCP server ${JSON.stringify(refused)} cannot be allowlisted: ${geminiServerNameProblem(refused)}`);
  // An empty value would mean "no allowlist" to Gemini CLI, so a set of none is still a list.
  return ["--allowed-mcp-server-names", allowed.length > 0 ? allowed.join(",") : "mission-control-none"];
}

/** Gemini CLI's system settings file, as 0.72.1 resolves it. */
export function geminiSystemSettingsPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const configured = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  if (configured) return configured;
  if (platform === "darwin") return "/Library/Application Support/GeminiCli/settings.json";
  if (platform === "win32") return "C:\\ProgramData\\gemini-cli\\settings.json";
  return "/etc/gemini-cli/settings.json";
}

/** Gemini CLI's system defaults file: configured, or beside the system settings. */
export function geminiSystemDefaultsPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || join(dirname(geminiSystemSettingsPath(env, platform)), "system-defaults.json");
}

/** The server names one settings file declares, or why it could not be read. */
function declaredServers(path: string): { names: string[] } | { problem: string } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { names: [] } : { problem: `could not read ${path}` };
  }
  const errors: ParseError[] = [];
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !value || typeof value !== "object" || Array.isArray(value)) {
    return { problem: `${path} is not valid JSON` };
  }
  const servers = (value as { mcpServers?: unknown }).mcpServers;
  if (servers === undefined) return { names: [] };
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return { problem: `mcpServers in ${path} is not an object` };
  return { names: Object.keys(servers) };
}

/**
 * Why this launch cannot start exactly the pinned set, or null when it can.
 *
 * Reads only the layers the overlay cannot replace. A file that cannot be read refuses the launch
 * rather than passing it: an unknown layer is not one known to declare nothing.
 */
export function geminiResidentMcpProblem(input: {
  cwd: string;
  missionServer: string | null;
  names: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): string | null {
  const allowed = new Set([...(input.missionServer ? [input.missionServer] : []), ...input.names]);
  const layers: Array<[string, string]> = [
    ["the workspace's Gemini CLI settings", join(input.cwd, ".gemini", "settings.json")],
    // Gemini CLI reads a relative override from its own working directory, the launch's `cwd`.
    ["Gemini CLI's system settings", resolve(input.cwd, geminiSystemSettingsPath(input.env, input.platform))],
    ["Gemini CLI's system defaults", resolve(input.cwd, geminiSystemDefaultsPath(input.env, input.platform))],
  ];
  for (const [label, path] of layers) {
    const read = declaredServers(path);
    if ("problem" in read) return `${label}: ${read.problem}`;
    const clash = read.names.find((name) => allowed.has(name));
    if (clash) {
      return `${label} (${path}) also declare the MCP server ${clash}, which Gemini CLI would load beside or in place of the one Mission Control passes it`;
    }
  }
  return null;
}

/**
 * Why a launch carrying Mission's server would not get Mission's own copy, or null.
 *
 * The workspace and system layers merge over the user settings a launch-private home carries,
 * and beside the servers ACP `session/new` passes, so a same-name entry there replaces or runs
 * beside Mission's. Checked on every launch that carries it, on both runtimes.
 */
export function geminiMissionServerProblem(input: { cwd: string; serverName: string; env?: NodeJS.ProcessEnv }): string | null {
  return geminiResidentMcpProblem({ cwd: input.cwd, missionServer: input.serverName, names: [], env: input.env });
}
