import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

// This file is the entire Droid executable in the fixture. It makes no network calls.
if (process.env.FACTORY_API_KEY !== "offline-factory-fixture-key") process.exit(21);
const home = process.env.HOME;
const state = dirname(home);
const record = (input) => appendFileSync(join(state, "factory-fixture.jsonl"), JSON.stringify(input) + "\n");
const settings = { autonomyLevel: "off", modelId: "custom:fixture", reasoningEffort: "high" };
const workerFile = "proof/factory-worker.txt";
const workerText = "mission-factory-worker-v1\n";
let sessionId;
let turn;
let mission = null;
let missionPolls = 0;
// Droid connects a passed server asynchronously: report it connecting once before it is ready.
const register = (servers) => { mission = servers?.[0] ?? null; missionPolls = 0; };
const missionTools = () => [...new Set(mission.env.MISSION_MCP_ALLOWED_CALLS.split(",").map((call) => call.split(":")[0]))];
let pending;
record({ method: "start", pid: process.pid, home });
const emit = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const notify = (notification) => emit({ type: "notification", method: "droid.session_notification", params: { sessionId, notification } });
const replyId = () => `reply-${turn}`;
const toolId = () => `tool-${turn}`;
function finish(reason = "completed", text = "Droid checked the assigned workspace.") {
  if (reason === "completed") {
    notify({ type: "assistant_text_complete", messageId: replyId(), blockIndex: 0 });
    notify({ type: "create_message", message: {
      id: replyId(), parentId: turn, role: "assistant", createdAt: Date.now(), updatedAt: Date.now(),
      content: [{ type: "text", text }],
    } });
  }
  notify({ type: "agent_turn_completed", reason, turnId: turn });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (body = {}) => emit({ id, result: body });
  if (pending && id === pending.id && result) {
    const { name } = pending;
    pending = undefined;
    record({ method: "answer", sessionId, turn, requestId: id, result });
    const allowed = Object.keys(result).length === 1 && result.selectedOption === "proceed_once";
    if (name === "Create") {
      if (allowed) {
        // This path is fixed fixture data, not extracted from the prompt. Exclusive creation
        // refuses an existing file or symlink, and a pre-existing proof directory fails too.
        mkdirSync(dirname(workerFile));
        writeFileSync(workerFile, workerText, { flag: "wx" });
        notify({ type: "tool_result", messageId: `result-${turn}`, toolUseId: toolId(), isError: false });
      } else {
        notify({ type: "tool_execution_phase_changed", toolUseId: toolId(), toolName: name, phase: "settled_without_execution" });
      }
      finish("completed", allowed ? "Droid wrote the worker proof." : "Droid did not write the worker proof.");
    } else if (allowed) {
      const update = { type: "tool_progress_update", toolUseId: toolId(), toolName: "Execute" };
      notify({ ...update, update: { type: "message", text: "fixture raw tool output" } });
      notify({ ...update, update: { type: "tool_result", fullOutput: "fixture raw tool output", exitCode: 7 } });
      notify({ type: "assistant_text_delta", messageId: replyId(), blockIndex: 0, textDelta: "The command returned output. " });
      const resultFile = join(state, "factory-release-result");
      const deadline = performance.now() + 30_000;
      while (!existsSync(resultFile)) {
        if (performance.now() >= deadline) throw new Error("Timed out waiting for the fixture result release");
        await delay(20);
      }
      notify({ type: "tool_result", messageId: `result-${turn}`, toolUseId: toolId(), isError: true });
      finish();
    } else {
      finish();
    }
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
    record({ method, sessionId, pid: process.pid, home, cwd: process.cwd(), params });
    reply({ sessionId, cwd: process.cwd(), settings });
  } else if (method === "droid.add_user_message") {
    turn = params.messageId;
    record({ method, sessionId, turn, text: params.text });
    const create = params.text.includes(`Create only ${workerFile} with exactly ${JSON.stringify(workerText)}, then go idle.`);
    if (create || params.text.includes("request fixture approval")) {
      const name = create ? "Create" : "Execute";
      const details = create
        ? { type: "create", filePath: workerFile, fileName: "factory-worker.txt", content: workerText }
        : { type: "exec", command: "exit 7", fullCommand: "exit 7" };
      const toolUse = { type: "tool_use", id: toolId(), name, input: create ? { file_path: workerFile } : { command: "exit 7" } };
      pending = { id: `permission-${turn}`, name };
      record({ method: "droid.request_permission", sessionId, turn, requestId: pending.id, toolUseId: toolUse.id, name });
      if (!create) {
        notify({ type: "assistant_text_delta", messageId: replyId(), blockIndex: 0, textDelta: "Droid is checking the workspace. " });
      }
      notify({ type: "tool_call", toolUse });
      emit({ id: pending.id, type: "request", method: "droid.request_permission", params: {
        toolUses: [{ toolUse, confirmationType: details.type, details }],
        options: [{ value: "proceed_once", label: "Allow once" }, { value: "cancel", label: "Deny" }],
      } });
      reply();
    } else {
      reply();
      finish();
    }
  } else if (method === "droid.interrupt_session") {
    pending = undefined;
    reply();
    finish("cancelled");
  } else if (method === "droid.close_session") {
    reply();
  } else {
    emit({ id, error: { code: -32601, message: "Unexpected fixture method" } });
  }
}
