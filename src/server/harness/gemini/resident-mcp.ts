import type { ResidentMcpEntry } from "../types.ts";
import type { AcpMcpServer } from "./acp-protocol.ts";

// A Resident's pinned MCP set on agy: `HARNESS_CAPABILITIES.gemini.mcpSelection`, mechanism
// `gemini-home-overlay`.
//
// Measured on agy 1.5.28 (`spike-findings.md`, answers 2 and 18): ACP `session/new` takes stdio
// and HTTP servers (`initialize` advertises `mcpCapabilities: { http: true }`, no SSE), and agy
// starts them beside the servers in `<gemini dir>/config/mcp_config.json`. No flag and no `_meta`
// option keeps the latter out; a private `--gemini-dir` without that file does
// (`agy-home.ts`). So the exact set is two moves: the launch runs on a private dir that carries
// none of the operator's servers, and the pinned set arrives in `session/new` alone.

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

/** The remote transports a pinned set needs that this agy did not advertise, by name. */
export function geminiUnsupportedRemoteServers(
  entries: readonly ResidentMcpEntry[],
  capabilities: { http?: boolean; sse?: boolean } | undefined,
): string[] {
  return entries
    .filter((entry) => entry.shape === "http" && capabilities?.[entry.transport] !== true)
    .map((entry) => entry.name);
}
