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
const notify = (notification) => write({ method: "droid.session_notification", params: { sessionId, notification } });
const tokenUsage = { inputTokens: 10, outputTokens: 8, cacheReadTokens: 4, cacheCreationTokens: 2, thinkingTokens: 1 };
let sessionId;
let turnId;

for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id, type, result, factoryApiVersion, factoryProtocolVersion } = JSON.parse(line);
  assert.equal(factoryApiVersion, "1.0.0");
  assert.equal(factoryProtocolVersion, "1.406.0");
  if (type === "response") {
    appendFileSync("calls.jsonl", JSON.stringify({ method: "answer", id, result }) + "\n");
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
  } else if (method === "droid.add_user_message") {
    turnId = params.messageId;
    const delta = (textDelta) => notify({
      type: "assistant_text_delta", messageId: "reply-" + turnId, blockIndex: 0, textDelta,
    });
    if (params.text.startsWith("permission") || params.text === "interrupt" || params.text === "ask") {
      // Request before the acknowledgement exercises independent request ids and deferred display.
      const ask = params.text === "ask";
      write({
        type: "request", factoryApiVersion: "1.0.0", id: params.text,
        method: ask ? "droid.ask_user" : "droid.request_permission",
        params: ask ? {
          toolCallId: "q", questions: [{ index: 7, topic: "Scope", question: "Which tests?", options: ["All", "Unit"] }],
        } : {
          toolUses: [{
            toolUse: { type: "tool_use", id: "action", name: "Execute", input: { command: "npm test" } },
            confirmationType: "exec", details: { type: "exec", command: "npm", fullCommand: "npm test" },
          }],
          options: [{ label: "Allow", value: "proceed_once" }, { label: "Never", value: "cancel" }],
        },
      });
      write({ id, result: {} });
      if (params.text === "permission-crash") process.stdout.write("", () => process.exit(1));
      continue;
    }
    delta("reply ");
    if (params.text === "reject") {
      write({ id, error: { code: -1, message: process.env.FACTORY_API_KEY } });
      continue;
    }
    if (params.text === "hold" || params.text === "crash") {
      write({ id, result: {} });
      delta("partial");
      if (params.text === "crash") process.stdout.write("", () => process.exit(1));
      continue;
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
