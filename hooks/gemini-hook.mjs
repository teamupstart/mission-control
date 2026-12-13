#!/usr/bin/env node
import { captureTerminalEnv } from "../src/shared/harness-runtime.mjs";
import { postHookEvent, readStdin } from "../src/shared/hook-bridge.mjs";
import { opensPullRequest, pullRequestEdit } from "../src/shared/pr-command.mjs";

/**
 * Launch-scoped hook bridge for Google Gemini CLI.
 *
 * Gemini CLI requires hooks to write valid JSON to stdout and nothing else; any
 * diagnostic text must never reach stdout. We forward normalized lifecycle fields
 * to Mission Control's local hook receiver. Ordinary calls continue with `{}`.
 */
async function main() {
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw.trim()) payload = JSON.parse(raw);
  } catch {
    /* ignore malformed or empty hook payload */
  }
  const event = process.argv[2] || payload.hook_event_name || payload.event || "";
  const input = payload.tool_input ?? payload.input;
  const command =
    input?.command ??
    input?.cmd ??
    (typeof input === "string" ? input : undefined);
  const edit = event === "BeforeTool" ? pullRequestEdit(command) : undefined;
  const decision = await postHookEvent({
    agent: "gemini",
    event,
    sessionId: payload.session_id ?? payload.sessionId ?? null,
    cwd: payload.cwd ?? null,
    transcriptPath: payload.transcript_path ?? payload.transcriptPath ?? null,
    ts: Date.now(),
    env: captureTerminalEnv(),
    toolName: payload.tool_name ?? payload.toolName,
    pullRequestEdit: edit,
    prompt: payload.prompt,
    message: payload.message,
    source: payload.source ?? payload.notification_type,
    reason: payload.reason,
    prCreated: opensPullRequest(command) ? true : undefined,
  });
  const output = edit && decision?.decision === "block" && typeof decision.reason === "string"
    ? { decision: "deny", reason: decision.reason } : {};
  await new Promise((resolve) => process.stdout.write(`${JSON.stringify(output)}\n`, resolve));
}

main().finally(() => process.exit(0));
