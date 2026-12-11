import type { MiddlewareHandler } from "hono";
import { MISSION_MCP_TOOL_HEADER } from "@shared/mission-mcp-calls.ts";
import { COPILOT_MISSION_MCP_TOOLS, copilotToolAllowed } from "../mission-mcp.ts";
import type { Registry } from "../registry.ts";
import { missionMcpCredential, systemResidentCredential } from "./caller.ts";

/** The typed refusal the gate answers with (C2). */
export const COPILOT_TOOL_NOT_ALLOWED = "copilot_tool_not_allowed";

/**
 * The Copilot tool gate (C2 in `docs/plans/copilot/phased-plan.md`).
 *
 * A launch requirement only pre-approves tools on the argv: the bundled MCP server registers every
 * tool for every session. So every request a Copilot session's MCP server makes is checked here,
 * before any route runs. The server tags each request with the tool it is running
 * (`missionMcpCallTag`) and the session's signed credential. A request whose credential belongs to
 * a system resident's session is refused with 403 `copilot_tool_not_allowed` unless its tag is in
 * `COPILOT_MISSION_MCP_TOOLS`. A request from that session with no tag at all - an MCP server
 * from an older build, or anything else holding its credential - is refused too.
 *
 * Every other caller passes untouched: the gate only narrows, and only for system residents.
 * A request with no credential cannot be recognised here, so Copilot's own MCP server fails
 * closed instead: the daemon launches it restricted (`MISSION_MCP_ALLOWED_CALLS_ENV`), and it sends
 * no request without the credential and none outside the list (`missionMcpCallRefusal`). Copilot
 * has no shell or other built-in tool to reach the daemon any other way (`COPILOT_BUILTIN_TOOLS`).
 */
export function copilotToolGate(registry: Registry): MiddlewareHandler {
  return async (c, next) => {
    const credential = missionMcpCredential(c);
    if (!credential || !systemResidentCredential(registry, credential)) return next();
    const tag = c.req.header(MISSION_MCP_TOOL_HEADER);
    if (copilotToolAllowed(tag)) return next();
    return c.json({
      code: COPILOT_TOOL_NOT_ALLOWED,
      error: `Copilot may not call ${tag ? `\`${tag}\`` : "this tool"}. Its Mission Control tools are: ${COPILOT_MISSION_MCP_TOOLS.join(", ")}. Explain how the person can do this themselves instead.`,
      tool: tag ?? null,
    }, 403);
  };
}
