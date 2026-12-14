#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const codex = argv[0] === "login" || argv[0] === "exec" || argv[0] === "debug";
const claudeSdk = !codex && argv.includes("stream-json");
const root = process.env[codex ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"];
const settings = JSON.parse(readFileSync(join(root, "fixture.json"), "utf8"));
const record = entry => appendFileSync(join(root, "calls.jsonl"), JSON.stringify(entry) + "\n");
const emit = entry => process.stdout.write(JSON.stringify(entry) + "\n");
const usage = { input_tokens: 12, output_tokens: 7 };

if (argv[0] === "debug") {
  record({ kind: "catalog", pid: process.pid, argv, env: Object.keys(process.env) });
  emit({ models: [{
    slug: settings.missingModel ? "other-model" : "gpt-6-luna",
    shell_type: "unified_exec", apply_patch_tool_type: "freeform",
    tool_mode: "code_mode_only", experimental_supported_tools: ["clock"], model_messages: { user: "personal instructions" },
  }] });
  process.exitCode = settings.catalogExitCode ?? 0;
} else if (argv.includes("status")) {
  record({ kind: "probe", pid: process.pid, argv, env: Object.keys(process.env) });
  if (codex) {
    const status = {
      subscription: "Logged in using ChatGPT", api: "Logged in using an API key", out: "Not logged in",
    }[settings.login] + "\n";
    if (settings.probeOutputBytes === undefined) process.stderr.write(status);
    else process.stdout.write(status + "x".repeat(settings.probeOutputBytes - Buffer.byteLength(status)));
  } else {
    emit({
      loggedIn: settings.login !== "out", authMethod: settings.login === "api" ? "apiKey" : "claude.ai",
      apiProvider: settings.apiProvider ?? "firstParty", email: "fixture@example.invalid",
    });
  }
  process.exitCode = settings.probeExitCode ?? (settings.login === "out" ? 1 : 0);
} else if (!claudeSdk) {
  const parts = [];
  for await (const chunk of process.stdin) parts.push(chunk);
  answer(Buffer.concat(parts).toString(), []);
} else {
  const controls = [];
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    const frame = JSON.parse(line);
    if (frame.type === "control_request") {
      controls.push(frame.request);
      emit({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: {} } });
    }
    if (frame.type !== "user") continue;
    const content = frame.message.content;
    answer(typeof content === "string" ? content : content.map(block => block.text).join(""), controls);
    lines.close();
    process.stdin.destroy();
    break;
  }
}

function writeReply(frames) {
  const stdout = frames.map(frame => JSON.stringify(frame) + "\n").join("");
  // Print and exec cap both streams together. Keep the reply valid whichever stream is padded.
  const padding = " ".repeat(!claudeSdk && settings.replyBytes ? settings.replyBytes - Buffer.byteLength(stdout) : 0);
  if (settings.padReplyOnStderr) {
    process.stdout.write(stdout, () => process.stderr.write(padding));
  } else {
    process.stdout.write(stdout + padding);
  }
}

function sizeStructuredPatch(verdict, bytes) {
  // The SDK caps the re-serialized value. Keep each text field within its 8,000-character limit.
  const fields = Array.from({ length: 11 }, (_, i) => `detail-${i}`);
  for (const id of fields) verdict.set[id] = "";
  let remaining = bytes - Buffer.byteLength(JSON.stringify(verdict));
  for (const id of fields) {
    const width = Math.min(remaining, 24_000);
    verdict.set[id] = "€".repeat(Math.floor(width / 3)) + "x".repeat(width % 3);
    remaining -= width;
  }
  if (remaining !== 0) throw new Error("Fixture patch cannot reach the requested byte size");
}

function answer(prompt, controls) {
  const session = randomUUID();
  const override = argv.find(arg => arg.startsWith("model_catalog_json="));
  const catalog = override ? JSON.parse(readFileSync(JSON.parse(override.slice(19)), "utf8")) : null;
  // Inherit the provider's process group and keep running if only the provider is killed.
  const descendant = claudeSdk && settings.failure === "hang"
    ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { detached: false, stdio: "ignore" })
    : null;
  record({
    kind: "turn", pid: process.pid, descendantPid: descendant?.pid, argv,
    env: Object.keys(process.env), prompt, controls, session, catalog,
  });
  if (settings.failure === "hang") {
    setTimeout(() => emit({ type: "unexpected-late-reply" }), 30_000);
    return;
  }
  if (settings.exitCode !== undefined) process.exitCode = settings.exitCode;
  const verdict = { set: { description: settings.description ?? "fixture edit" }, unsure: [], submitIntent: { wants: false, confidence: 0.99 } };
  const message = settings.failure === "auth" ? "401 Unauthorized: private fixture draft"
    : "usage_limit_reached: private fixture draft";
  const status = settings.failure === "auth" ? 401 : 429;
  if (codex) {
    const opened = { type: "thread.started", thread_id: session };
    if (settings.failure === "auth" || settings.failure === "quota") {
      writeReply([opened, { type: "turn.failed", error: { message, status, resetAt: settings.resetAt } }]);
      process.exitCode = 1;
      return;
    }
    const replyFrame = { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(verdict) } };
    const completed = settings.failure === "incomplete" ? [] : [{ type: "turn.completed", usage }];
    const failedAfterCompletion = settings.failure === "failed-after-completion"
      ? [{ type: "turn.failed", error: { message: "Fixture failure after completion" } }] : [];
    writeReply([opened, replyFrame, ...completed, ...failedAfterCompletion]);
    return;
  }
  if (settings.terminalReason) {
    emit({
      type: "result", subtype: "error_during_execution", is_error: true, session_id: session,
      terminal_reason: settings.terminalReason, result: settings.terminalDetail ?? "", errors: [],
    });
    process.exitCode = 1;
    return;
  }
  if (settings.failure === "auth" || settings.failure === "quota") {
    const sdkReset = claudeSdk && settings.resetAt !== undefined;
    if (sdkReset) emit({
      type: "rate_limit_event", session_id: session, rate_limit_info: { status: "rejected", resetsAt: settings.resetAt / 1_000 },
    });
    emit({
      type: "result", subtype: "error_during_execution", is_error: true, session_id: session,
      terminal_reason: "api_error", errors: [message], status, resetAt: sdkReset ? undefined : settings.resetAt,
    });
    process.exitCode = 1;
    return;
  }
  if (claudeSdk && settings.replyBytes) sizeStructuredPatch(verdict, settings.replyBytes);
  const modelUsage = Object.fromEntries((settings.reportedModels ?? ["claude-haiku-4-5-20251001"]).map(id => [id, {
    inputTokens: 12, outputTokens: 7, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: .001,
  }]));
  writeReply([{
    type: "result", subtype: settings.failure === "unsuccessful-result" ? "error_max_turns" : "success",
    is_error: settings.failure === "success-with-error", session_id: session,
    result: claudeSdk && settings.replyBytes ? "" : JSON.stringify(verdict),
    structured_output: verdict, usage, modelUsage,
  }]);
}
