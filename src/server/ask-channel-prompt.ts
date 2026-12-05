import { DECISION_CONTEXT_RULE } from "@shared/decision-asks.ts";
import { PLAN_DECISIONS_TOOL } from "./plans/tools.ts";

// Keep this module independent of state and configuration so harness drivers can import it
// before the daemon selects its state home.
export const ASK_USER_QUESTION_TOOL = "AskUserQuestion";
export const OPERATOR_INPUT_TOOLS = ["request_input", PLAN_DECISIONS_TOOL] as const;

function askChannelToolName(serverName: string, tool: string): string {
  return `mcp__${serverName}__${tool}`;
}

/** Shared Mission Control guidance, using the tool names exposed by the launch harness. */
export function operatorInputGuidance(toolName: (tool: string) => string = (tool) => tool): string {
  const [ask, plan] = OPERATOR_INPUT_TOOLS.map(toolName);
  const blocker = toolName("report_blocker");
  return `## Requesting operator input

Whenever you need an answer, clarification, or decision from the operator, use Mission Control's \`${ask}\` MCP tool. For selectable decisions on a plan or approval of a plan, use \`${plan}\` so the operator can review the plan and its choices together.

For \`${ask}\`, use \`options\` for discrete choices. ${DECISION_CONTEXT_RULE} For plan forms, put the background in the plan and give each decision its own options with tradeoffs and a recommendation.

Send requests through the attention inbox. Never ask as ordinary prose or through a built-in question tool. If the Mission Control tool is unavailable, report that limitation.

If \`${ask}\` returns a receipt, the answer will arrive later as a message. Continue work that does not depend on the answer. If nothing else remains, say what is waiting and end your turn. If \`${plan}\` returns a receipt, do only read-only preparation, then end your turn and wait for the answer before acting on the plan. A receipt or dismissal grants no approval.

Outside routine local command waits, use \`${blocker}\` when waiting on someone or something other than the operator. If another person owns the answer, ask where they will see it and include the link in the blocker. Then end your turn.

## Waiting for local commands

For a long-running local command, prefer a completion notification or a wait that returns when the command exits. If you need to poll, do independent work first. Schedule the first check near the expected finish, using a longer wait or interruptible sleep if the harness supports it. If the command is still running, back off between checks within the tool's limits. Check sooner if the command needs input or an error needs attention.`;
}

export function askChannelRedirect(serverName: string): string {
  return operatorInputGuidance((tool) => askChannelToolName(serverName, tool));
}

/**
 * Remove Claude's built-in question tool only when the same launch supplies the Mission
 * Control replacement. The allowed tools are additions to the permission rules.
 */
export function sdkAskChannel(serverName: string | null) {
  if (!serverName) return null;
  return {
    allowedTools: OPERATOR_INPUT_TOOLS.map((tool) => askChannelToolName(serverName, tool)),
    disallowedTools: [ASK_USER_QUESTION_TOOL],
    redirect: askChannelRedirect(serverName),
  };
}
