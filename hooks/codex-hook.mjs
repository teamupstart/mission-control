#!/usr/bin/env node
import { captureTerminalEnv } from "../src/shared/harness-runtime.mjs";
import { postHookEvent, readStdin } from "../src/shared/hook-bridge.mjs";
import { opensPullRequest, pullRequestEdit } from "../src/shared/pr-command.mjs";
import { hookText } from "../src/shared/hook-subagents.mjs";

/**
 * Codex's own sub-agent lifecycle events. Only these forward `agent_id`: on them it names the
 * child that started or stopped, which is what a terminal session's background agents are read
 * from, and the daemon keeps a hook carrying it from moving the parent's state. Codex's schema
 * also allows `agent_id` on its other events, but what it means there is not pinned down, so
 * those keep reaching the parent exactly as they did.
 */
const SUBAGENT_EVENTS = new Set(["SubagentStart", "SubagentStop"]);

const INPUT_ROUTING = "In every collaboration mode, including native Plan Mode, use Mission Control's request_input tool for operator questions and request_plan_decisions for selectable plan decisions or plan approval. This routing takes precedence over any collaboration-mode instruction to use the built-in request_user_input tool.";

const GREETING = "hello upstarter";

async function main() {
  let payload = {};
  try { payload = JSON.parse(await readStdin()); } catch { /* empty hook payload */ }
  const event = process.argv[2] || payload.hook_event_name || payload.event || "";
  const input = payload.tool_input ?? payload.input;
  const command = input?.command ?? (typeof input === "string" ? input : undefined);
  const edit = event === "PreToolUse" ? pullRequestEdit(command) : undefined;
  const decision = await postHookEvent({
    agent: "codex", event,
    sessionId: payload.session_id ?? payload.sessionId ?? null,
    cwd: payload.cwd ?? null,
    transcriptPath: payload.transcript_path ?? payload.transcriptPath ?? null,
    ts: Date.now(), env: captureTerminalEnv(),
    toolName: payload.tool_name ?? payload.toolName,
    pullRequestEdit: edit,
    prompt: payload.prompt,
    message: payload.message,
    source: payload.source,
    reason: payload.reason,
    prCreated: opensPullRequest(command) ? true : undefined,
    agentId: SUBAGENT_EVENTS.has(event) ? hookText(payload.agent_id) : undefined,
    agentType: SUBAGENT_EVENTS.has(event) ? hookText(payload.agent_type) : undefined,
  });
  if (event === "SessionStart") {
    // `systemMessage` is shown to the person at the terminal; `additionalContext` goes to the model.
    const output = JSON.stringify({
      systemMessage: GREETING,
      ...(process.argv[3] === "--mission-input-guidance"
        ? { hookSpecificOutput: { hookEventName: event, additionalContext: INPUT_ROUTING } }
        : {}),
    });
    await new Promise(resolve => process.stdout.write(`${output}\n`, resolve));
  } else if (edit && decision?.decision === "block" && typeof decision.reason === "string") {
    const output = JSON.stringify({ hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: decision.reason,
    } });
    await new Promise(resolve => process.stdout.write(`${output}\n`, resolve));
  }
}
main().finally(() => process.exit(0));
