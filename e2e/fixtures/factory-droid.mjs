import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

// This file is the entire Droid executable in the fixture. It makes no network calls.
if (process.env.FACTORY_API_KEY !== "offline-factory-fixture-key") process.exit(21);
const home = process.env.HOME;
const state = dirname(home);
const record = (input) => appendFileSync(join(state, "factory-fixture.jsonl"), JSON.stringify(input) + "\n");
const settings = { autonomyLevel: "off", modelId: "custom:fixture", reasoningEffort: "high" };
let sessionId;
let turn;
const emit = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const notify = (notification) => emit({ method: "droid.session_notification", params: { sessionId, notification } });
function finish(reason = "completed") {
  notify({ type: "assistant_text_delta", messageId: turn, blockIndex: 0, textDelta: "Droid checked the assigned workspace." });
  notify({ type: "agent_turn_completed", reason, turnId: turn });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (body = {}) => emit({ id, result: body });
  if (id === "permission" && result) {
    record({ method: "answer", result });
    finish();
  } else if (method === "droid.list_models") {
    reply({ models: [
      { id: "custom:fixture", displayName: "Fixture custom model", supportedReasoningEfforts: ["low", "high"], disabledReasoningEfforts: ["low"] },
      { id: "custom:disabled", displayName: "Unavailable fixture model", disabled: true },
    ] });
  } else if (method === "droid.initialize_session") {
    sessionId = params.sessionId;
    record({ method, pid: process.pid, home, cwd: process.cwd(), params });
    if (existsSync(join(state, "factory-refuse"))) {
      reply({ sessionId, worktree: { path: state }, settings });
      continue;
    }
    writeFileSync(join(home, "fixture-session"), sessionId);
    reply({ sessionId, worktree: { path: process.cwd() }, settings });
  } else if (method === "droid.load_session") {
    sessionId = readFileSync(join(home, "fixture-session"), "utf8");
    record({ method, pid: process.pid, home, cwd: process.cwd(), params });
    reply({ sessionId, cwd: process.cwd(), settings });
  } else if (method === "droid.add_user_message") {
    turn = params.messageId;
    record({ method, sessionId, text: params.text });
    reply();
    if (params.text.includes("request fixture approval")) {
      emit({ id: "permission", type: "request", method: "droid.request_permission", params: {
        toolUses: [{ toolUse: { type: "tool_use", id: "tool-1", name: "Create", input: {} }, confirmationType: "create",
          details: { type: "create", filePath: "fixture.txt", fileName: "fixture.txt", content: "fixture only" } }],
        options: [{ value: "proceed_once", label: "Allow once" }, { value: "cancel", label: "Deny" }],
      } });
    } else finish();
  } else if (method === "droid.interrupt_session") {
    reply();
    finish("cancelled");
  } else if (method === "droid.close_session") {
    reply();
  } else {
    emit({ id, error: { code: -32601, message: "Unexpected fixture method" } });
  }
}
