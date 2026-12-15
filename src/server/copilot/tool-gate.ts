import type { Context, MiddlewareHandler } from "hono";
import { MISSION_MCP_TOOL_HEADER } from "@shared/mission-mcp-calls.ts";
import { COPILOT_WAKE_CANNOT_ACT } from "@shared/copilot-show.ts";
import { COPILOT_MISSION_MCP_TOOLS, copilotToolAllowed, copilotWakeRefused } from "../mission-mcp.ts";
import type { Registry } from "../registry.ts";
import { residentTurnOrigin } from "../residents/loop-store.ts";
import { copilotCaller, missionMcpCredential, systemResidentCredential } from "./caller.ts";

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
 * A tool in `COPILOT_WAKE_REFUSED_TOOLS` is also refused, with 403 `copilot_wake_cannot_act`, while
 * Copilot's run is on a wake turn (`residentTurnOrigin`, C10): a daily wake may suggest, never act.
 *
 * Every other caller passes untouched: the gate only narrows, and only for system residents.
 * A request with no credential cannot be recognised here, so Copilot's own MCP server fails
 * closed instead: the daemon launches it restricted (`MISSION_MCP_ALLOWED_CALLS_ENV`), and it sends
 * no request without the credential and none outside the list (`missionMcpCallRefusal`). Copilot
 * has no shell or other built-in tool to reach the daemon any other way (`COPILOT_BUILTIN_TOOLS`):
 * its one built-in, the harness's tool search, only loads tool definitions.
 */
export function copilotToolGate(registry: Registry): MiddlewareHandler {
  return async (c, next) => {
    const credential = missionMcpCredential(c);
    if (!credential || !systemResidentCredential(registry, credential)) return next();
    const tag = c.req.header(MISSION_MCP_TOOL_HEADER);
    if (copilotToolAllowed(tag)) {
      if (copilotWakeRefused(tag) && copilotWakeTurn(c, registry)) {
        return c.json({
          code: COPILOT_WAKE_CANNOT_ACT,
          error: `Copilot may not call \`${tag}\` on a wake turn: a wake only suggests, and never moves or acts on the person's dashboard. Keep it as a suggestion for the next time the person talks to you.`,
          tool: tag,
        }, 403);
      }
      return next();
    }
    return c.json({
      code: COPILOT_TOOL_NOT_ALLOWED,
      error: `Copilot may not call ${tag ? `\`${tag}\`` : "this tool"}. Its Mission Control tools are: ${COPILOT_MISSION_MCP_TOOLS.join(", ")}. Explain how the person can do this themselves instead.`,
      tool: tag ?? null,
    }, 403);
  };
}

/**
 * Whether the calling session's run is on a wake turn right now (C10), read at call time. A caller
 * that is not Copilot's live run counts as one, so the refusal fails closed; the route then refuses
 * such a caller on its own.
 */
export function copilotWakeTurn(c: Context, registry: Registry): boolean {
  const caller = copilotCaller(c, registry);
  return !caller || residentTurnOrigin(caller.runId) === "wake";
}
