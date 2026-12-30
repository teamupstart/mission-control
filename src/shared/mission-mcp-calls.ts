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
  workflow_library: "operation",
};

/** The tag a call is made under: the tool name, or `<tool>:<action>` for a per-action tool. */
export function missionMcpCallTag(tool: string, input: unknown): string {
  const field = MISSION_MCP_PER_ACTION_TOOLS[tool];
  if (!field) return tool;
  const action = input && typeof input === "object" ? (input as Record<string, unknown>)[field] : undefined;
  return typeof action === "string" && /^[a-z_]{1,40}$/.test(action) ? `${tool}:${action}` : `${tool}:unknown`;
}

/**
 * The environment variable naming, comma separated, the only calls a launch-scoped Mission MCP
 * server may make (`missionMcpCallTag` spellings). The daemon sets it on a system resident's
 * (Copilot's) server, on launch and on resume. Absent on every other server, which keeps every tool.
 */
export const MISSION_MCP_ALLOWED_CALLS_ENV = "MISSION_MCP_ALLOWED_CALLS";

/** The allowed calls an environment value names, or null when the server is not restricted. */
export function parseMissionMcpAllowedCalls(raw: string | undefined): readonly string[] | null {
  if (raw === undefined) return null;
  return raw.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/**
 * Tools only a restricted server that names them offers: Copilot's own memory and progress tools
 * (Phase 4 of `docs/plans/copilot/`), its self-edit and its schedule edit (Phase 5). An ordinary
 * session's server never lists them, so no other agent sees their names or descriptions. The daemon
 * refuses any caller but Copilot for the memory and self-edit tools; `update_schedule` shares the
 * Missions page's own update route.
 * The one declaration: `COPILOT_MISSION_MCP_TOOLS` spreads it, and a test refuses a new `copilot_*`
 * tool missing from it.
 */
export const MISSION_MCP_RESTRICTED_ONLY_TOOLS = [
  "copilot_get_learner",
  "copilot_record_learning",
  "copilot_get_achievements",
  // Phase 5: Copilot changing its own settings.
  "update_copilot_settings",
  // Phase 5: editing a recurring mission's definition, which Copilot's Act group needs. Other agents
  // edit missions on the Missions page, as before, so their servers keep not offering it.
  "update_schedule",
  // Read-only daemon state directory and narrow host context for Copilot setup help.
  "copilot_get_daemon_environment",
] as const;

/**
 * Set to `1` only by the daemon's own probe of a bundle (`publishedTools` in
 * `src/server/mission-mcp.ts`), which asks what the bundle can publish at all, the restricted-only
 * tools included. No agent's server is launched with it.
 */
export const MISSION_MCP_PROBE_ENV = "MISSION_MCP_PROBE";

/** Whether a server offers `tool` at all: some allowed call names it or one of its actions. */
export function missionMcpToolOffered(allowed: readonly string[] | null, tool: string, probe = false): boolean {
  if (allowed === null) return probe || !(MISSION_MCP_RESTRICTED_ONLY_TOOLS as readonly string[]).includes(tool);
  return allowed.some((entry) => entry === tool || entry.startsWith(`${tool}:`));
}

/**
 * Why a restricted server must not send a daemon request, or null to send it. The server fails
 * closed here rather than leaving the decision to the daemon's gate alone: that gate recognises a
 * system resident by the caller credential, so a request sent without one (the credential not yet
 * readable) would reach the daemon as an anonymous machine-token call that no gate narrows.
 */
export function missionMcpCallRefusal(
  allowed: readonly string[] | null,
  tag: string | undefined,
  credential: string,
): string | null {
  if (allowed === null) return null;
  if (!tag) return "Mission Control refused this request: it was not made for a tool.";
  if (!allowed.includes(tag)) {
    return `Mission Control refused \`${tag}\`: this session may call only ${allowed.join(", ")}. Explain how the person can do this themselves instead.`;
  }
  if (!credential) {
    return `Mission Control refused \`${tag}\`: this session's credential is not readable yet, and it sends no request without one. Try again in a moment.`;
  }
  return null;
}
