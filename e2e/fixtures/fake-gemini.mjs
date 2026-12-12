#!/usr/bin/env node
/**
 * Stand-in for the `gemini` CLI binary, so the browser suite spends zero model tokens
 * and never reaches Google's APIs or the operator's real `~/.gemini`.
 *
 * Accepts `--version` for Setup and prompt-free model catalog discovery; the headless
 * one-shot shape Mission Control's offline runner uses (`-p "" --output-format json`, prompt on
 * stdin), which it answers with the CLI's JSON envelope; and `--acp` for the embedded runtime: a
 * scripted Agent Client Protocol server over stdio, shaped like the frames recorded against
 * Gemini CLI 0.72.1 (`test/fixtures/gemini/acp/probe-0.72.1.jsonl`). Records every invocation
 * under `MC_E2E_RECORD_DIR/gemini/`, with the prompt and the tool-lockdown settings it was
 * handed for a headless run, and every ACP request under `MC_E2E_RECORD_DIR/gemini-acp/`.
 *
 * In `--acp` mode the prompt text picks the script:
 *   - `GEMINI_ASK`: asks permission to edit a file, then reports which option was chosen.
 *   - `SLOWLY`: streams one chunk and holds the turn open until `session/cancel`.
 *   - `GEMINI_MCP`: starts the Mission Control MCP server `session/new` passed, asks through its
 *     real `request_input` tool, writes `GEMINI_SECONDARY.md` into every `--include-directories`
 *     root, and records one long-context request (400k input) in the chat file.
 *   - anything else: one thought, then `gemini answered: <prompt>`.
 * Each turn is written to the session's chat file under `GEMINI_CLI_HOME/.gemini/tmp/`,
 * where the daemon's transcript reader finds it, exactly as Gemini CLI writes its own.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const recordDir = process.env.MC_E2E_RECORD_DIR;

function record(extra) {
  if (!recordDir) return;
  const dir = join(recordDir, "gemini");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `invocation-${Date.now()}-${process.pid}.json`),
    JSON.stringify({
      argv,
      cwd: process.cwd(),
      envHome: process.env.GEMINI_CLI_HOME ?? null,
      trustWorkspace: process.env.GEMINI_CLI_TRUST_WORKSPACE ?? null,
      // The global memory file real Gemini CLI reads into every request's system instruction:
      // where an embedded launch's out-of-band standing instructions land.
      globalMemory: readGlobalMemory(),
      // The user skills real Gemini CLI would load: `*/SKILL.md` one level under each root.
      skills: readUserSkills(),
      ...extra,
    }, null, 2),
  );
}

/**
 * Each user skill root Gemini CLI 0.72.1 reads under its home, with the entries holding a
 * `SKILL.md` it would load (through links, as Gemini follows them). Only what a session launched
 * with this home sees; a spec compares it with the session's own skill folder.
 */
function readUserSkills() {
  const home = process.env.GEMINI_CLI_HOME?.trim() || homedir();
  const roots = { gemini: join(home, ".gemini", "skills"), agents: join(home, ".agents", "skills") };
  return Object.fromEntries(Object.entries(roots).map(([name, root]) => {
    let entries = [];
    try {
      entries = readdirSync(root).filter((entry) => existsSync(join(root, entry, "SKILL.md"))).sort();
    } catch {
      // No such root: nothing loads from it.
    }
    return [name, entries];
  }));
}

function readGlobalMemory() {
  const home = process.env.GEMINI_CLI_HOME?.trim();
  if (!home) return null;
  try {
    return readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8");
  } catch {
    return null;
  }
}

/** The settings file the runner points the CLI at, read back so a spec can assert the lockdown. */
function systemSettings() {
  const path = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  if (!path) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return "unreadable";
  }
}

/** A canned reply per background job, recognised by the job's own prompt wording. */
function replyFor(prompt) {
  if (prompt.includes("You name coding tasks")) return JSON.stringify({ title: "Gemini Named This Task" });
  return "{}";
}

function readStdin() {
  return new Promise((resolve) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { text += chunk; });
    process.stdin.on("end", () => resolve(text));
  });
}

const flag = (name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};

if (argv.length === 1 && argv[0] === "--version") {
  record({});
  process.stdout.write("0.25.0-e2e-mock\n", () => process.exit(0));
} else if (argv[0] === "--acp") {
  record({});
  serveAcp();
} else if (argv.includes("-p") && flag("--output-format") === "json") {
  const prompt = await readStdin();
  const model = flag("--model") ?? "gemini-2.5-flash";
  record({ prompt, model, systemSettings: systemSettings(), headless: process.env.MISSION_HEADLESS ?? null });
  const envelope = {
    session_id: `e2e-${process.pid}`,
    response: replyFor(prompt),
    stats: { models: { [model]: { tokens: { prompt: 120, candidates: 12, cached: 0, thoughts: 0 } } } },
  };
  process.stdout.write(JSON.stringify(envelope), () => process.exit(0));
} else {
  record({});
  process.stderr.write(`fake-gemini: refusing unexpected invocation: ${JSON.stringify(argv)}\n`);
  process.exit(64);
}

function serveAcp() {
  const tmpRoot = join(process.env.GEMINI_CLI_HOME?.trim() || homedir(), ".gemini", "tmp");
  const MODES = {
    availableModes: [
      { id: "default", name: "Default", description: "Prompts for approval" },
      { id: "autoEdit", name: "Auto Edit", description: "Auto-approves edit tools" },
      { id: "yolo", name: "YOLO", description: "Auto-approves all tools" },
      { id: "plan", name: "Plan", description: "Read-only mode" },
    ],
  };
  const MODELS = {
    availableModels: [
      { modelId: "auto", name: "Auto" },
      { modelId: "gemini-2.5-pro", name: "gemini-2.5-pro" },
    ],
    currentModelId: "auto",
  };
  /** sessionId -> { cwd, chat, mode, model, cancel?: () => void } */
  const sessions = new Map();
  /** Our own outbound request ids -> resolve. */
  const asked = new Map();
  let nextAsk = 0;

  const write = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const record = (method, params) => {
    if (!recordDir) return;
    const dir = join(recordDir, "gemini-acp");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${method.replace(/\//g, "_")}-${Date.now()}-${randomUUID().slice(0, 8)}.json`),
      JSON.stringify({ method, params }, null, 2),
    );
  };
  const update = (sessionId, body) => write({ method: "session/update", params: { sessionId, update: body } });
  const chatLine = (session, entry) =>
    appendFileSync(session.chat, `${JSON.stringify({ id: randomUUID(), timestamp: new Date().toISOString(), ...entry })}\n`);
  const promptText = (prompt) =>
    (Array.isArray(prompt) ? prompt : [])
      .filter((b) => b?.type === "text")
      .map((b) => b.text)
      .join("\n");
  const ask = (params) =>
    new Promise((resolve) => {
      const id = nextAsk++;
      asked.set(id, resolve);
      write({ id, method: "session/request_permission", params });
    });

  function openChat(sessionId, cwd) {
    const projectHash = createHash("sha256").update(cwd).digest("hex");
    const chats = join(tmpRoot, projectHash, "chats");
    mkdirSync(chats, { recursive: true });
    const chat = join(chats, `session-${new Date().toISOString().replace(/[:.]/g, "-")}-${sessionId.slice(0, 8)}.jsonl`);
    const now = new Date().toISOString();
    writeFileSync(chat, `${JSON.stringify({ kind: "session_metadata", sessionId, projectHash, startTime: now, lastUpdated: now })}\n`);
    return chat;
  }

  function findChat(sessionId) {
    if (!existsSync(tmpRoot)) return null;
    for (const project of readdirSync(tmpRoot)) {
      const chats = join(tmpRoot, project, "chats");
      if (!existsSync(chats)) continue;
      const hit = readdirSync(chats).find((name) => name.includes(sessionId.slice(0, 8)));
      if (hit) return join(chats, hit);
    }
    return null;
  }

  const usage = { inputTokens: 1200, outputTokens: 40, cachedReadTokens: 200, thoughtTokens: 10, totalTokens: 1250 };
  const done = (session, stopReason = "end_turn") => ({
    stopReason,
    usage,
    _meta: { quota: { model_usage: [{ model: session.model === "auto" ? "gemini-2.5-pro" : session.model }] } },
  });

  /** Every `--include-directories` root this agent process was given. */
  const includedDirs = argv.flatMap((arg, i) => (arg === "--include-directories" && argv[i + 1] ? [argv[i + 1]] : []));

  /** Run real Mission Control tools through the server `session/new` passed, without a model call. */
  async function withMissionMcp(session, work) {
    const server = (session.mcpServers ?? []).find((s) => s?.name === "mission-control");
    if (!server) return "This session has no Mission Control MCP server.";
    const env = { ...process.env, ...Object.fromEntries((server.env ?? []).map((e) => [e.name, e.value])) };
    const child = spawn(server.command, server.args ?? [], { cwd: session.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const pending = new Map();
    let sequence = 0;
    const settleAll = (reason) => {
      for (const settle of pending.values()) settle({ error: { message: reason } });
    };
    child.on("error", (error) => settleAll(String(error)));
    child.on("exit", (code) => settleAll(`MCP server exited with code ${code}`));
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id) pending.get(message.id)?.(message);
    });
    const request = (method, params) => new Promise((resolveRequest) => {
      const id = ++sequence;
      pending.set(id, (message) => { pending.delete(id); resolveRequest(message); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    try {
      await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-gemini", version: "1" } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      return await work(request);
    } finally {
      child.stdin.end();
    }
  }

  async function runPrompt(sessionId, text) {
    const session = sessions.get(sessionId);
    chatLine(session, { type: "user", content: [{ text }] });
    if (text.includes("GEMINI_MCP")) {
      update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Asking the operator**\nThrough Mission Control" } });
      for (const dir of includedDirs) writeFileSync(join(dir, "GEMINI_SECONDARY.md"), "written by the fake Gemini CLI\n");
      const receipt = await withMissionMcp(session, async (request) => {
        const called = await request("tools/call", {
          name: "request_input",
          arguments: {
            question: "Which schema should Gemini use?",
            options: [{ label: "v1", detail: "Keep the current schema" }, { label: "v2", detail: "Migrate to the new schema" }],
          },
        });
        return called.result?.content?.map((part) => part.text).join("\n") ?? JSON.stringify(called.error ?? called);
      });
      const reply = `request_input answered: ${receipt}\nwrote ${includedDirs.length} secondary checkout(s)`;
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
      chatLine(session, {
        type: "gemini",
        model: "gemini-2.5-pro",
        content: reply,
        tokens: { input: 400_000, output: 2_000, cached: 0, thoughts: 0, tool: 0, total: 402_000 },
      });
      return done(session);
    }
    if (text.includes("SLOWLY")) {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working slowly" } });
      await new Promise((resolve) => {
        session.cancel = resolve;
      });
      session.cancel = null;
      chatLine(session, { type: "gemini", model: "gemini-2.5-pro", content: "Working slowly", status: "cancelled" });
      return done(session, "cancelled");
    }
    if (text.includes("GEMINI_ASK")) {
      update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Planning the edit**\nNeeds approval" } });
      const toolCall = {
        toolCallId: "write-notes",
        title: "Writing to NOTES.md",
        kind: "edit",
        status: "pending",
        content: [{ type: "diff", path: "NOTES.md", oldText: null, newText: "notes\n" }],
        locations: [{ path: "NOTES.md" }],
      };
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall });
      const answer = await ask({
        sessionId,
        toolCall,
        options: [
          { optionId: "proceed_always", name: "Allow for this session", kind: "allow_always" },
          { optionId: "proceed_always_and_save", name: "Allow for all future sessions", kind: "allow_always" },
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      });
      const outcome = answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled";
      record("permission_answer", { outcome });
      if (outcome === "cancelled") return done(session, "cancelled");
      const allowed = outcome.startsWith("proceed");
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "write-notes", status: allowed ? "completed" : "failed" });
      const reply = allowed ? `Gemini wrote NOTES.md after ${outcome}.` : "Gemini left NOTES.md alone.";
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
      chatLine(session, { type: "gemini", model: "gemini-2.5-pro", content: reply });
      return done(session);
    }
    update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Reading the request**\nShort" } });
    const reply = `gemini answered: ${text}`;
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
    chatLine(session, {
      type: "gemini",
      model: "gemini-2.5-pro",
      content: reply,
      tokens: { input: 1200, output: 40, cached: 200, thoughts: 10, total: 1250 },
    });
    return done(session);
  }

  async function handle(frame) {
    const { id, method, params } = frame;
    if (method === undefined && id !== undefined) {
      const resolve = asked.get(id);
      asked.delete(id);
      resolve?.(frame.result);
      return;
    }
    record(method, params);
    const ok = (result) => write({ id, result });
    const fail = (code, message, data) => write({ id, error: { code, message, ...(data ? { data } : {}) } });
    switch (method) {
      case "initialize":
        return ok({
          protocolVersion: 1,
          authMethods: [],
          agentInfo: { name: "gemini-cli", title: "Gemini CLI", version: "0.72.1-e2e-mock" },
          agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true } },
        });
      case "session/new": {
        const sessionId = randomUUID();
        sessions.set(sessionId, {
          cwd: params.cwd,
          chat: openChat(sessionId, params.cwd),
          mode: "default",
          model: "auto",
          mcpServers: params.mcpServers ?? [],
        });
        return ok({ sessionId, modes: { ...MODES, currentModeId: "default" }, models: MODELS });
      }
      case "session/load": {
        const chat = findChat(params.sessionId);
        if (!chat) return fail(-32603, "Internal error", { details: `Invalid session identifier "${params.sessionId}".` });
        sessions.set(params.sessionId, { cwd: params.cwd, chat, mode: "default", model: "auto", mcpServers: params.mcpServers ?? [] });
        // History replays before the response, as Gemini CLI does it.
        update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed history" } });
        return ok({ modes: { ...MODES, currentModeId: "default" }, models: MODELS });
      }
      case "session/set_mode": {
        const session = sessions.get(params.sessionId);
        if (!session) return fail(-32603, "Internal error", { details: "no such session" });
        session.mode = params.modeId;
        update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: params.modeId });
        return ok({});
      }
      case "session/set_model": {
        const session = sessions.get(params.sessionId);
        if (!session) return fail(-32603, "Internal error", { details: "no such session" });
        session.model = params.modelId;
        return ok({});
      }
      case "session/prompt": {
        if (!sessions.has(params.sessionId)) return fail(-32603, "Internal error", { details: "no such session" });
        return ok(await runPrompt(params.sessionId, promptText(params.prompt)));
      }
      case "session/cancel": {
        sessions.get(params?.sessionId)?.cancel?.();
        return;
      }
      default:
        if (id !== undefined) fail(-32601, `Method not found: ${method}`);
    }
  }

  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    void handle(frame).catch((err) => process.stderr.write(`fake-gemini acp: ${err?.stack ?? err}\n`));
  });
  lines.on("close", () => process.exit(0));
}
