// How a Mission MCP tool call names itself to the daemon.
//
// The bundled MCP server (`src/mcp/server.ts`) registers every tool for every session, so what a
// session may call cannot be decided by what its launch pre-approved. Every daemon request the
// server makes while running a tool carries the tool's name and the calling session's signed
// credential, and the daemon's gates read them: the Copilot tool gate
// (`src/server/copilot/tool-gate.ts`) refuses any tool not in `COPILOT_MISSION_MCP_TOOLS`.
//
// Browser-safe and free of `node:` imports, so the server and the daemon share one spelling.

/** The tool, as `missionMcpCallTag` spells it, that a request was made for. */
export const MISSION_MCP_TOOL_HEADER = "x-mission-mcp-tool";

/**
 * The calling session's signed credential, sent on every tool request. The same credential the
 * scout and session-control routes read from their own header, which only some tools send.
 */
export const MISSION_MCP_CALLER_HEADER = "x-mission-mcp-caller";

/**
 * Tools whose permission depends on what a call asks for, and the input field that says it. A
 * call to one is tagged `<tool>:<value>`, and a tool list names each allowed value the same way.
 */
export const MISSION_MCP_PER_ACTION_TOOLS: Readonly<Record<string, string>> = {
  mission_settings: "operation",
};

/** The tag a call is made under: the tool name, or `<tool>:<action>` for a per-action tool. */
export function missionMcpCallTag(tool: string, input: unknown): string {
  const field = MISSION_MCP_PER_ACTION_TOOLS[tool];
  if (!field) return tool;
  const action = input && typeof input === "object" ? (input as Record<string, unknown>)[field] : undefined;
  return typeof action === "string" && /^[a-z_]{1,40}$/.test(action) ? `${tool}:${action}` : `${tool}:unknown`;
}
