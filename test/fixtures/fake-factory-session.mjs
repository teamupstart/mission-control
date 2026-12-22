#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

assert.equal(process.env.FACTORY_API_KEY, "synthetic-droid-test");
assert.equal(process.env.TMPDIR, process.env.HOME);
assert.equal(process.env.WORK_UNIT_ID, "fixture-unit");
assert.equal(process.env.TRACEPARENT, "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01");

const mode = basename(process.cwd());
const settings = { modelId: "fixture-model", autonomyLevel: mode === "unsafe" ? "high" : "off" };
const binding = join(process.env.HOME, "native.json");
const write = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const notify = (notification, scope = sessionId) => write({ method: "droid.session_notification", params: { sessionId: scope, notification } });
const invoke = (id, name = "Execute") => notify({ type: "tool_call", toolUse: { type: "tool_use", id, name, input: { command: "do not record this command" } } });
// A minimal stdio MCP client, enough to model Droid connecting a passed server asynchronously.
let mcp = null;
function startMcp(server) {
  assert.equal(server.name, "mission-control");
  const env = { ...process.env, ...server.env };
  writeFileSync("registration.json", JSON.stringify({ keys: Object.keys(server.env).sort(), childKey: env.FACTORY_API_KEY ?? null }));
  const child = spawn(server.command, server.args, { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => appendFileSync("mcp-stderr.log", chunk));
  child.on("exit", (code) => appendFileSync("mcp-stderr.log", "exit " + code + "\n"));
  const waiting = new Map();
  let next = 1;
  const state = { child, tools: null, polls: 0 };
  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame = JSON.parse(line);
    waiting.get(frame.id)?.(frame);
  });
  const rpc = (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  state.call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
  void (async () => {
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-droid", version: "1" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    state.tools = (await rpc("tools/list", {})).result.tools.map((tool) => tool.name);
  })();
  return state;
}
const stopMcp = () => { mcp?.child.kill(); mcp = null; };
process.on("exit", stopMcp);
const expectedMissionTools = (server) => [...new Set(server.env.MISSION_MCP_ALLOWED_CALLS.split(",").map((call) => call.split(":")[0]))];
const mcpServer = (list) => ({
  name: "mission-control", status: "connected", source: "runtime", isManaged: false, serverType: "stdio", ...list,
});
function mcpServers() {
  if (!mcp || mode === "mcp-never") return [];
  if (mode === "mcp-failed" || existsSync("fail-mcp")) return [mcpServer({ status: "failed" })];
  if (mode === "mcp-connecting-forever") return [mcpServer({ status: "connecting" })];
  if (mode === "mcp-shadow") return [mcpServer({ source: "user" })];
  mcp.polls++;
  return [mcpServer(mcp.tools === null || mcp.polls < 3 ? { status: "connecting" } : {})];
}
function mcpTools() {
  if (!mcp?.tools) return [];
  let names = mcp.tools;
  if (mode === "mcp-stale") names = [...names, "control_session"];
  if (mode === "mcp-missing-tool") names = names.slice(1);
  return names.map((name) => ({ serverName: "mission-control", name, isEnabled: !(mode === "mcp-disabled-tool" && name === "report_status") }));
}
const tokenUsage = { inputTokens: 10, outputTokens: 8, cacheReadTokens: 4, cacheCreationTokens: 2, thinkingTokens: 1 };
let sessionId;
let turnId;
// Native context persists in the private home, as the real conversation does across restarts.
const contextFile = join(process.env.HOME, "context.json");
const readUsed = () => (existsSync(contextFile) ? JSON.parse(readFileSync(contextFile, "utf8")).used : 0);
const writeUsed = (used) => writeFileSync(contextFile, JSON.stringify({ used }));

for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id, type, result, factoryApiVersion, factoryProtocolVersion } = JSON.parse(line);
  assert.equal(factoryApiVersion, "1.0.0");
  assert.equal(factoryProtocolVersion, "1.406.0");
  if (type === "response") {
    appendFileSync("calls.jsonl", JSON.stringify({ method: "answer", id, result }) + "\n");
    if (typeof id === "string" && id.startsWith("mission-permission-")) {
      const outcome = result.selectedOption === "proceed_once" && mcp
        ? await mcp.call(id.slice("mission-permission-".length), { activity: "fixture status" })
        : { denied: true };
      writeFileSync("mission-result.json", JSON.stringify(outcome));
      notify({ type: "agent_turn_completed", turnId, reason: "completed" });
      continue;
    }
    if (id === "permission-activity") {
      writeFileSync("approval-answered", "");
      while (!existsSync("release-result")) await delay(10);
      const progress = (update) => notify({ type: "tool_progress_update", toolUseId: "approval-action", toolName: "Execute", update });
      const result = { type: "tool_result", messageId: "native-result", toolUseId: "approval-action" };
      progress({ type: "message", text: "fixture output part 1" });
      progress({ type: "message", text: "fixture output part 2" });
      progress({ type: "tool_result", fullOutput: "fixture output part 1fixture output part 2", exitCode: 7 });
      notify(result, "different-session");
      notify({ ...result, turnId: "different-turn" });
      writeFileSync("progress-sent", "");
      while (!existsSync("release-completion")) await delay(10);
      notify(result);
      notify(result);
      notify({ ...result, toolUseId: "other-action", isError: false });
    }
    if (id !== "interrupt") notify({ type: "agent_turn_completed", turnId, reason: "completed" });
    continue;
  }
  appendFileSync("calls.jsonl", JSON.stringify({ method, text: params.text, pid: process.pid }) + "\n");
  if (method === "droid.list_models") {
    write({ id, result: { models: [{
      id: "fixture-pinned", displayName: "Pinned", supportedReasoningEfforts: ["low", "high"],
    }] } });
  } else if (method === "droid.initialize_session" || method === "droid.load_session") {
    assert.equal(params.autoRejectPermissionRequests, false);
    assert.equal(params.disableBuiltinSkills, true);
    if (params.mcpServers) {
      assert.equal(params.mcpServers.length, 1);
      stopMcp();
      if (mode.startsWith("mcp")) {
        const server = params.mcpServers[0];
        mcp = startMcp(server);
        mcp.expected = expectedMissionTools(server);
        if (mode === "mcp-missing-tool" || mode === "mcp-disabled-tool") assert.ok(mcp.expected.length > 1);
      }
    }
    sessionId = params.sessionId;
    assert.equal(basename(process.env.HOME), "factory-droid-" + sessionId);
    if (method === "droid.initialize_session") {
      assert.equal(params.autonomyLevel, "off");
      assert.equal(params.cwd, process.cwd());
      settings.modelId = params.modelId ?? settings.modelId;
      settings.reasoningEffort = params.reasoningEffort ?? "low";
      writeFileSync(binding, JSON.stringify({ sessionId, cwd: process.cwd(), settings }), { flag: "wx" });
      if (mode === "cleanup-denied") chmodSync(dirname(process.env.HOME), 0o500);
      write({ id, result: { sessionId: mode === "mismatch" || mode === "cleanup-denied" ? "different" : sessionId, settings } });
    } else {
      const stored = JSON.parse(readFileSync(binding, "utf8"));
      assert.equal(stored.sessionId, sessionId);
      assert.equal(params.loadAllMessages, false);
      assert.equal(params.messageLimit, 1);
      assert.equal(params.maxBytes, 512 * 1024);
      const historyPath = join(process.env.HOME, "saved-history");
      const history = existsSync(historyPath) ? readFileSync(historyPath, "utf8") : "";
      const messages = history ? [history.slice(mode === "oversized-history" ? -(1024 * 1024) : -params.maxBytes)] : [];
      write({ id, result: { cwd: mode === "elsewhere" ? process.env.HOME : stored.cwd, settings: stored.settings, messages } });
    }
  } else if (method === "droid.list_mcp_servers") {
    write({ id, result: { servers: mcpServers(), summary: { total: 1, connected: 1, connecting: 0, failed: 0 } } });
  } else if (method === "droid.list_mcp_tools") {
    write({ id, result: { tools: mcpTools() } });
  } else if (method === "droid.get_context_stats") {
    const used = readUsed();
    const post = used === 1000;
    write({ id, result: mode === "stats-malformed" || (post && mode === "compact-post-malformed") ? { used: "many" } : {
      used, remaining: 100000 - used, limit: 100000, updatedAt: "2026-01-01T00:00:00Z",
      accuracy: mode === "compact-estimated" || (post && mode === "compact-post-estimated") ? "estimated" : "exact",
    } });
  } else if (method === "droid.compact_session") {
    appendFileSync("calls.jsonl", JSON.stringify({ method: "compact-params", params }) + "\n");
    if (mode === "compact-hang") continue;
    if (mode === "compact-disconnect") {
      write({ type: "notification", method: "droid.disconnect", params: {} });
      continue;
    }
    if (mode === "compact-hold") while (!existsSync("release-compact")) await delay(10);
    if (mode === "compact-malformed") {
      write({ id, result: { newSessionId: 5 } });
      continue;
    }
    if (mode !== "compact-flat") writeUsed(1000);
    write({ id, result: { newSessionId: mode === "compact-newid" ? "other" : sessionId, removedCount: 4 } });
  } else if (method === "droid.add_user_message") {
    turnId = params.messageId;
    writeUsed(readUsed() + 5000);
    const delta = (textDelta) => notify({
      type: "assistant_text_delta", messageId: "reply-" + turnId, blockIndex: 0, textDelta,
    });
    if (params.text.startsWith("mission-")) {
      const tool = params.text === "mission-other" ? "control_session" : "report_status";
      write({
        type: "request", factoryApiVersion: "1.0.0", id: "mission-permission-" + tool,
        method: "droid.request_permission",
        params: {
          toolUses: [{
            toolUse: { type: "tool_use", id: "mission-call", name: "mission-control___" + tool, input: { activity: "fixture status" } },
            confirmationType: "mcp_tool",
            details: { type: "mcp_tool", toolName: "mission-control___" + tool, impactLevel: "low", serverName: "mission-control", actualToolName: tool },
          }],
          options: [{ label: "Allow", value: "proceed_once" }, { label: "Never", value: "cancel" }],
        },
      });
      write({ id, result: {} });
      continue;
    }
    if (params.text.startsWith("permission") || params.text === "interrupt" || params.text === "ask") {
      // Request before the acknowledgement exercises independent request ids and deferred display.
      const activity = params.text === "permission-activity";
      if (activity) {
        delta("Waiting for permission. ");
        invoke("approval-action");
        invoke("other-action", "Read");
      }
      const ask = params.text === "ask";
      write({
        type: "request", factoryApiVersion: "1.0.0", id: params.text,
        method: ask ? "droid.ask_user" : "droid.request_permission",
        params: ask ? {
          toolCallId: "q", questions: [{ index: 7, topic: "Scope", question: "Which tests?", options: ["All", "Unit"] }],
        } : {
          toolUses: [{
            toolUse: { type: "tool_use", id: activity ? "approval-action" : "action", name: "Execute", input: { command: "npm test" } },
            confirmationType: "exec", details: { type: "exec", command: "npm", fullCommand: "npm test" },
          }],
          options: [{ label: "Allow", value: "proceed_once" }, { label: "Never", value: "cancel" }],
        },
      });
      if (activity) {
        writeFileSync("early-sent", "");
        while (!existsSync("release-ack")) await delay(10);
      }
      write({ id, result: {} });
      if (params.text === "permission-crash") process.stdout.write("", () => process.exit(1));
      continue;
    }
    delta("reply ");
    if (params.text === "reject") {
      write({ id, error: { code: -1, message: process.env.FACTORY_API_KEY } });
      continue;
    }
    if (["hold", "crash", "disconnect"].includes(params.text)) {
      write({ id, result: {} });
      invoke("unfinished-action");
      delta("partial");
      if (params.text === "crash") process.stdout.write("", () => process.exit(1));
      if (params.text === "disconnect") write({ type: "notification", method: "droid.disconnect", params: {} });
      continue;
    }
    if (params.text === "after disconnect") {
      invoke("unfinished-action");
      notify({ type: "tool_result", messageId: "stale-result", toolUseId: "unfinished-action", isError: false });
      invoke("next-action", "Read");
      notify({ type: "tool_result", messageId: "next-result", toolUseId: "next-action", isError: false });
    }
    if (mode.endsWith("-history")) writeFileSync(join(process.env.HOME, "saved-history"), "h".repeat(2 * 1024 * 1024));
    delta(params.text);
    notify({ type: "session_token_usage_changed", tokenUsage });
    notify({
      type: "agent_turn_completed", turnId, reason: params.text === "error" || params.text.startsWith("model_") ? params.text : "completed",
      ...(params.text.startsWith("model_") ? { error: "untrusted vendor details" } : {}),
      tokenUsage: params.text === "error" ? { ...tokenUsage, inputTokens: -1 } : tokenUsage,
      cumulativeTokenUsage: { ...tokenUsage, inputTokens: 100 },
    });
    write({ id, result: {} });
  } else if (method === "droid.interrupt_session") {
    notify({ type: "agent_turn_completed", turnId, reason: "cancelled" });
    if (mode === "gate-interrupt") {
      writeFileSync("completion-sent", "");
      while (!existsSync("release-interrupt")) await delay(10);
    }
    write({ id, result: {} });
  } else if (method === "droid.close_session") {
    stopMcp();
    if (mode === "descendant") {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
      child.unref();
      writeFileSync("descendant.pid", String(child.pid));
    }
    write({ id, result: {} });
  } else {
    assert.fail("unexpected method");
  }
}
