import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

// This file is the entire Droid executable in the fixture. It makes no network calls.
if (process.env.FACTORY_API_KEY !== "offline-factory-fixture-key") process.exit(21);
const home = process.env.HOME;
const state = dirname(home);
const record = (input) => appendFileSync(join(state, "factory-fixture.jsonl"), JSON.stringify(input) + "\n");
const settings = { autonomyLevel: "off", modelId: "custom:fixture", reasoningEffort: "high" };
let sessionId;
let turn;
let mission = null;
let missionPolls = 0;
// Droid connects a passed server asynchronously: report it connecting once before it is ready.
const register = (servers) => { mission = servers?.[0] ?? null; missionPolls = 0; };
const missionTools = () => [...new Set(mission.env.MISSION_MCP_ALLOWED_CALLS.split(",").map((call) => call.split(":")[0]))];
const emit = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const notify = (notification) => emit({ type: "notification", method: "droid.session_notification", params: { sessionId, notification } });
const replyId = () => `reply-${turn}`;
const toolId = () => `tool-${turn}`;
function finish(reason = "completed") {
  if (reason === "completed") {
    notify({ type: "assistant_text_complete", messageId: replyId(), blockIndex: 0 });
    notify({ type: "create_message", message: {
      id: replyId(), parentId: turn, role: "assistant", createdAt: Date.now(), updatedAt: Date.now(),
      content: [{ type: "text", text: "Droid checked the assigned workspace." }],
    } });
  }
  notify({ type: "agent_turn_completed", reason, turnId: turn });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (body = {}) => emit({ id, result: body });
  if (id === "permission" && result) {
    record({ method: "answer", result });
    if (result.selectedOption === "proceed_once") {
      const update = { type: "tool_progress_update", toolUseId: toolId(), toolName: "Execute" };
      notify({ ...update, update: { type: "message", text: "fixture raw tool output" } });
      notify({ ...update, update: { type: "tool_result", fullOutput: "fixture raw tool output", exitCode: 7 } });
      notify({ type: "assistant_text_delta", messageId: replyId(), blockIndex: 0, textDelta: "The command returned output. " });
      while (!existsSync(join(state, "factory-release-result"))) await delay(20);
      notify({ type: "tool_result", messageId: `result-${turn}`, toolUseId: toolId(), isError: true });
    }
    finish();
  } else if (method === "droid.list_models") {
    reply({ models: [
      { id: "custom:fixture", displayName: "Fixture custom model", supportedReasoningEfforts: ["low", "high"], disabledReasoningEfforts: ["low"] },
      { id: "custom:disabled", displayName: "Unavailable fixture model", disabled: true },
    ] });
  } else if (method === "droid.list_mcp_servers") {
    const status = ++missionPolls < 2 ? "connecting" : "connected";
    reply({ servers: mission ? [{ name: mission.name, status, source: "runtime", isManaged: false, serverType: "stdio" }] : [],
      summary: { total: 1, connected: 1, connecting: 0, failed: 0 } });
  } else if (method === "droid.list_mcp_tools") {
    reply({ tools: mission ? missionTools().map((name) => ({ serverName: mission.name, name, isEnabled: true })) : [] });
  } else if (method === "droid.initialize_session") {
    sessionId = params.sessionId;
    register(params.mcpServers);
    record({ method, pid: process.pid, home, cwd: process.cwd(), params });
    if (existsSync(join(state, "factory-refuse"))) {
      reply({ sessionId, worktree: { path: state }, settings });
      continue;
    }
    writeFileSync(join(home, "fixture-session"), sessionId);
    reply({ sessionId, worktree: { path: process.cwd() }, settings });
  } else if (method === "droid.load_session") {
    sessionId = readFileSync(join(home, "fixture-session"), "utf8");
    register(params.mcpServers);
    record({ method, pid: process.pid, home, cwd: process.cwd(), params });
    reply({ sessionId, cwd: process.cwd(), settings });
  } else if (method === "droid.add_user_message") {
    turn = params.messageId;
    record({ method, sessionId, text: params.text });
    if (params.text.includes("request fixture approval")) {
      const toolUse = { type: "tool_use", id: toolId(), name: "Execute", input: { command: "exit 7" } };
      notify({ type: "assistant_text_delta", messageId: replyId(), blockIndex: 0, textDelta: "Droid is checking the workspace. " });
      notify({ type: "tool_call", toolUse });
      emit({ id: "permission", type: "request", method: "droid.request_permission", params: {
        toolUses: [{ toolUse, confirmationType: "exec", details: { type: "exec", command: "exit 7", fullCommand: "exit 7" } }],
        options: [{ value: "proceed_once", label: "Allow once" }, { value: "cancel", label: "Deny" }],
      } });
      reply();
    } else {
      reply();
      finish();
    }
  } else if (method === "droid.interrupt_session") {
    reply();
    finish("cancelled");
  } else if (method === "droid.close_session") {
    reply();
  } else {
    emit({ id, error: { code: -32601, message: "Unexpected fixture method" } });
  }
}
