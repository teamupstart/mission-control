import { DECISION_CONTEXT_RULE } from "@shared/decision-asks.ts";
import { EXTERNAL_LINK_RULE } from "@shared/inbox-link-guidance.ts";
import { SESSION_AWAITING_LIMITS } from "@shared/types.ts";
import { REMOTE_APPROVAL_RELAY_LEAD, REMOTE_INBOX_TOOLS, remoteApprovalSteps } from "@shared/remote-inbox.ts";
import { PLAN_DECISIONS_TOOL } from "./plans/tools.ts";

// Keep this module independent of state and configuration so harness drivers can import it
// before the daemon selects its state home.
export const ASK_USER_QUESTION_TOOL = "AskUserQuestion";
export const OPERATOR_INPUT_TOOLS = ["request_input", PLAN_DECISIONS_TOOL] as const;

export const REVIEW_ESCALATION_THRESHOLD =
  "materially change how the feature works, significantly increase scope, complexity, or effort, or only guard against a deep corner case unlikely to surface in practice";

/** Shared escalation clause reused by both session launch prompts and repair packets. */
export function reviewEscalationClause(askTool = "request_input"): string {
  return `before implementing a judge or reviewer finding that would ${REVIEW_ESCALATION_THRESHOLD}, ask the operator through \`${askTool}\``;
}

/** Compact escalation reminder for harness-agnostic workflow and Inspector repair packets. */
export function reviewEscalationReinforcement(askTool = "request_input"): string {
  return `Before ${reviewEscalationClause(askTool).slice("before ".length)} with options, tradeoffs, and your recommendation.`;
}

function askChannelToolName(serverName: string, tool: string): string {
  return `mcp__${serverName}__${tool}`;
}

/** Shared Mission Control guidance, using the tool names exposed by the launch harness. */
export function operatorInputGuidance(toolName: (tool: string) => string = (tool) => tool): string {
  const [ask, plan] = OPERATOR_INPUT_TOOLS.map(toolName);
  const sessionControl = toolName("request_session_control");
  const report = toolName("post_report");
  const reply = toolName("spoken_reply");
  const blocker = toolName("report_blocker");
  const awaiting = toolName("report_awaiting");
  const clearAwaiting = toolName("clear_awaiting");
  return `## Requesting operator input

Whenever you need an answer, clarification, or decision from the operator, use Mission Control's \`${ask}\` MCP tool. For selectable decisions on a plan or approval of a plan, use \`${plan}\` so the operator can review the plan and its choices together.

For \`${ask}\`, use \`options\` for discrete choices. ${DECISION_CONTEXT_RULE} For plan forms, put the background in the plan and give each decision its own options with tradeoffs and a recommendation.

Send requests through the attention inbox. Never ask as ordinary prose or through a built-in question tool. If the Mission Control tool is unavailable, report that limitation. Do not use \`${ask}\` to ask for permission to inspect or steer other sessions; when your session may request control, call \`${sessionControl}\` instead (answering a question cannot grant it).

If \`${ask}\` returns a receipt, the answer will arrive later as a message. Continue work that does not depend on the answer. If nothing else remains, say what is waiting and end your turn. If \`${plan}\` returns a receipt, do only read-only preparation, then end your turn and wait for the answer before acting on the plan. The operator may choose Remind me later on a plan: it stays unapproved, a message tells you so and when they will be asked again, and the answer still arrives later as a message. Keep holding, and do not file it again or poll. A receipt, a Remind me later or a dismissal grants no approval.

Use \`${blocker}\` when you are waiting on someone other than the operator, or on something that will not wake you when it is done. If another person owns the answer, ask where they will see it and include the link in the blocker. Then end your turn.

## Escalating material review or judge feedback

Fix straightforward bugs, regressions, and clear defects from workflow or review feedback directly. However, ${reviewEscalationClause(ask)}. Summarize the judge's concern, offer discrete options (implement as requested, take a simpler compromise, or skip/defer), state the tradeoffs, and mark your recommendation.

## Linking external resources in Inbox submissions

${EXTERNAL_LINK_RULE} This applies across \`${ask}\`, \`${plan}\`, \`${report}\`, and written replies paired with \`${reply}\`.

## Declaring waits on background work

Always call \`${awaiting}\` before you wait on background work, so the operator sees that you are waiting, what for, and when you expect it to finish. Without it your card reads as idle or stuck. This applies whenever you would end a turn, or pause inside one, for more than about two minutes while something else runs:

- a test suite, build or other command you started in the background;
- CI checks on a pull request you pushed;
- a monitor or watcher you started;
- a sleep, timer or scheduled wakeup you set for yourself.

Give a one-line \`what\`, the \`wakeSource\` that will resume you (\`command\`, \`monitor\`, \`wakeup\` or \`other\`), and a realistic \`expectedBy\` estimate as an ISO 8601 time with a time zone, at most ${SESSION_AWAITING_LIMITS.maxMinutes} minutes ahead. Read the current time with \`date -u +%Y-%m-%dT%H:%M:%SZ\`. Call it after the work has started and before you end the turn or start the sleep. When you wake and the work is still running, call it again with a new estimate. If the wait ends inside the same turn, or you stop waiting because you cancelled the work, call \`${clearAwaiting}\`. Never use it to wait on a person.

## Waiting for local commands

For a long-running local command, prefer a completion notification or a wait that returns when the command exits. If you need to poll, do independent work first. Schedule the first check near the expected finish, using a longer wait or interruptible sleep if the harness supports it. If the command is still running, back off between checks within the tool's limits. Check sooner if the command needs input or an error needs attention.`;
}

/**
 * The system-prompt section a Claude SDK session launched with the Remote Control preview on
 * carries (step 7 of Phase 5, docs/plans/remote-control-sdk-sessions). Worded for a turn that
 * arrives through Remote Control, because the prompt is fixed when the query starts and Remote
 * Control is turned on later, on the running session.
 */
export function remoteControlGuidance(serverName: string): string {
  const [list, answer] = REMOTE_INBOX_TOOLS.map((tool) => askChannelToolName(serverName, tool));
  return `## Remote Control

A turn the operator types through Remote Control (the Claude app or claude.ai/code) is the operator's own instruction. When they ask, work through Mission Control inbox cards with \`${list}\`: show one card at a time, and record the answer they give in their next message with \`${answer}\`. Never answer a card they did not decide. If a tool call is declined with "${REMOTE_APPROVAL_RELAY_LEAD}", the card is shown to them: ${remoteApprovalSteps(`\`${answer}\``)}`;
}

export function askChannelRedirect(serverName: string): string {
  return operatorInputGuidance((tool) => askChannelToolName(serverName, tool));
}

/**
 * Remove Claude's built-in question tool only when the same launch supplies the Mission
 * Control replacement. The allowed tools are additions to the permission rules.
 */
export function sdkAskChannel(serverName: string | null, preapproved: readonly string[] = []) {
  if (!serverName) return null;
  return {
    // The operator input tools, plus any Mission tool the launch pre-approves (the intent tools
    // while `editable-intent` is on, `intentMissionMcpTools`), as the terminal launch's argv does.
    allowedTools: [...new Set([...OPERATOR_INPUT_TOOLS, ...preapproved])].map((tool) => askChannelToolName(serverName, tool)),
    disallowedTools: [ASK_USER_QUESTION_TOOL],
    redirect: askChannelRedirect(serverName),
  };
}
