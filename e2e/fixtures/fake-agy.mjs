#!/usr/bin/env node
/**
 * Stand-in for Google's Antigravity CLI (`agy`), so the browser suite spends zero model tokens
 * and never reaches Google or the operator's real `~/.gemini`.
 *
 * Every shape here is copied from the frames recorded against agy 1.5.28 by
 * `scripts/probe-antigravity.ts` (`test/fixtures/antigravity/acp/probe-1.5.28.jsonl`), and
 * `test/antigravity-acp-contract.test.ts` drives this file against that recording, so the fake
 * cannot drift from real agy unnoticed. Where agy was not measured (the stream-json events
 * between `init` and `result`), the fake answers only with what was measured.
 *
 * Accepts:
 *   - `--version` (also overridden by `FAKE_AGY_VERSION`), `login --status`, `usage --json` and `models`, for Setup, quota and the model
 *     catalog. `FAKE_AGY_SIGNED_OUT=1`, or `{"signedIn": false}` in `fake-agy-state.json` under
 *     `MC_E2E_RECORD_DIR` (read on every invocation, so a spec can flip it), makes
 *     `login --status`, `usage --json`, `models` and `session/new` fail as a signed-out agy does.
 *     `{"malformedUsage": true}` makes `usage --json` exit successfully with truncated JSON.
 *     `{"version": "1.5.25"}` in the same file changes what `--version` prints.
 *   - `-p <prompt>` / `--print=<prompt>` with `--output-format json`: the print-mode JSON
 *     envelope. The prompt is the flag's value; agy does not read stdin in this form.
 *   - `--input-format stream-json --output-format stream-json -p=`: one prompt per stdin line,
 *     `{"event":"user","message":{"content":"..."}}`, answered with `init` and `result` events.
 *   - `acp [flags]`: a scripted Agent Client Protocol server over stdio.
 *
 * In `acp` mode the prompt text picks the script:
 *   - `AGY_ASK`: asks permission to write NOTES.md, then reports which option was chosen.
 *   - `AGY_ASK_HOLD`: stops after the approved write begins until the turn is interrupted.
 *   - `SLOWLY`: streams one chunk and holds the turn open until `session/cancel`.
 *   - `AGY_MCP`: starts the Mission Control MCP server `session/new` passed, asks through its
 *     real `request_input` tool, writes `AGY_SECONDARY.md` into every `additionalDirectories`
 *     root, and reports one long-context request (400k input). Outside `auto` mode the
 *     `call_mcp_tool` call first asks permission unless allowed by `~/.gemini/antigravity-cli/settings.json`.
 *   - `AGY_MCP_CREATE_TASK`: calls Mission Control's real `create_task` MCP tool, honoring
 *     `permissions.{deny,ask,allow}` read once from `<gemini dir>/antigravity-cli/settings.json`
 *     at process start (matching real agy 1.5.30).
 *   - `AGY_MCP_OTHER`: calls an unrelated `other-server:create_task` MCP tool under the same
 *     permission engine, proving `mcp(mission-control/*)` never broadens trust to other servers.
 *   - `AGY_MCP_READ_SESSIONS`: calls Mission Control's real `read_sessions` MCP tool under the
 *     same permission engine, proving Mission Control's own authorization checks still run.
 *   - `AGY_AUTO`: runs one `run_command` call. In `auto` mode it runs without asking, as agy's
 *     auto mode does for a safe command; in any other mode it asks first.
 *   - `AGY_AUTO_HOLD`: starts the same `run_command` call without asking and holds it running
 *     until `session/cancel`, so a spec can read a card while an auto-approved call is live.
 *   - `AGY_EFFORT`: echo the current session thought level.
 *   - `AGY_QUOTA`: the measured quota refusal, a warning streamed as the reply with
 *     `stopReason: end_turn` and no usage.
 *   - a background job's prompt (the task titler's, for one): that job's canned JSON answer, so
 *     the offline `headless` runner's one-shot ACP session gets the reply a real model would give.
 *   - anything else: `agy answered: <prompt>`.
 * Each turn is appended to the session's transcripts under
 * `<gemini dir>/antigravity-cli/brain/<sessionId>/.system_generated/logs/` (`transcript.jsonl`
 * compact with ~4 KiB middle-truncation and JSON-stringified tool args, plus untruncated
 * `transcript_full.jsonl` with native tool args), matching agy's own dual-file format.
 *
 * Records every invocation under `MC_E2E_RECORD_DIR/agy/` and every ACP request under
 * `MC_E2E_RECORD_DIR/agy-acp/`.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const VERSION = "1.5.28";
const argv = process.argv.slice(2);
const MCP_INIT_TIMEOUT_MS = Number(process.env.FAKE_AGY_MCP_INIT_TIMEOUT_MS) || 15_000;
const recordDir = process.env.MC_E2E_RECORD_DIR;
/** A spec's switches, read on every invocation so a running suite can flip them. */
const state = (() => {
  const file = recordDir ? join(recordDir, "fake-agy-state.json") : null;
  try {
    return file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  } catch {
    return {};
  }
})();
const signedOut = process.env.FAKE_AGY_SIGNED_OUT === "1" || state.signedIn === false;
const REPORTED_VERSION = typeof state.version === "string" ? state.version : (process.env.FAKE_AGY_VERSION || VERSION);

function record(extra) {
  if (!recordDir) return;
  const dir = join(recordDir, "agy");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `invocation-${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}.json`),
    JSON.stringify({ argv, cwd: process.cwd(), ...extra }, null, 2),
  );
}

const flagValue = (name) => {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) return argv[i + 1];
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  return undefined;
};

/** The models agy 1.5.28 offered the probe account, including multiple effort-suffixed variants per model. */
const MODELS = [
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  ...(state.suffixlessNeon ? [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon (Auto)" }] : []),
  { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
];
const DEFAULT_MODEL = typeof state.openingModel === "string" ? state.openingModel : MODELS[0].modelId;
const baseModelOf = (id) => id.replace(/-(low|medium|high|xhigh)$/, "");
const BASE_MODEL_OPTIONS = [...new Map(
  MODELS.map((m) => [
    baseModelOf(m.modelId),
    { value: baseModelOf(m.modelId), name: m.name.replace(/ \(.*\)$/, "") },
  ]),
).values()];
const defaultEffortFor = (modelId) => {
  const suffix = /-(low|medium|high|xhigh)$/.exec(modelId)?.[1];
  if (suffix) return suffix;
  if (modelId === "gemini-4-neon") {
    return state.suffixlessNeon === "unreported" ? null : state.suffixlessNeon ? "medium" : "high";
  }
  if (modelId === "gemini-4-carbon") return "medium";
  if (modelId === "gemini-4-hydrogen" || modelId === "claude-sonnet-5-5") return "low";
  return "high";
};

const TOKENS = { input_tokens: 1200, output_tokens: 40, thinking_tokens: 0, cache_read_tokens: 200, total_tokens: 1440 };

function printEnvelope(response, usage = TOKENS) {
  return { conversation_id: randomUUID(), status: "SUCCESS", response, duration_seconds: 0.5, num_turns: 1, usage };
}

/** A canned reply per background job, recognised by the job's own prompt wording, or null. */
function jobReplyFor(prompt) {
  if (prompt.includes("You name coding tasks")) return JSON.stringify({ title: "Gemini Named This Task" });
  return null;
}

function replyFor(prompt) {
  return jobReplyFor(prompt) ?? "{}";
}

function readStdin() {
  return new Promise((resolve) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { text += chunk; });
    process.stdin.on("end", () => resolve(text));
  });
}

const write = (text) => new Promise((resolve) => process.stdout.write(text, resolve));

if (argv.length === 1 && argv[0] === "--version") {
  record({});
  await write(`${REPORTED_VERSION}\n`);
} else if (argv[0] === "login" && argv.includes("--status")) {
  record({});
  if (signedOut) {
    await write("Not signed in.\n");
    process.exitCode = 1;
  } else if (state.apiKey) {
    await write("Signed in via Gemini API key (GEMINI_API_KEY).\n");
  } else if (state.vertex) {
    await write("Signed in (Application Default Credentials (ADC), project: offline-test).\n");
  } else {
    await write("Signed in as operator@example.com (Google OAuth).\n");
  }
} else if (argv[0] === "usage" && argv.includes("--json")) {
  record({});
  if (signedOut) {
    await write(`${JSON.stringify({ conversation_id: "", status: "ERROR", response: "", error: "Not signed in. Run agy login.", usage: TOKENS })}\n`);
    process.exitCode = 1;
  } else if (state.malformedUsage) {
    await write('{"status":"SUCCESS","command":');
  } else {
    await write(`${JSON.stringify(usageEnvelope())}\n`);
  }
} else if (argv[0] === "models") {
  record({});
  if (signedOut) {
    await write("Fetching available models...\n");
    process.stderr.write("Error: Not signed in. Run agy acp --login.\n");
    process.exitCode = 1;
  } else {
    await write(`Fetching available models...\n${MODELS.map((m) => `${m.modelId}\t${m.name}`).join("\n")}\n`);
  }
} else if (argv[0] === "acp") {
  // Whether the launch was a headless one-shot, and which human pane (if any) it could be
  // attributed to: the offline runner must strip every pane identity it inherited.
  record({
    headless: process.env.MISSION_HEADLESS ?? null,
    panes: [process.env.TMUX_PANE ?? "", process.env.WEZTERM_PANE ?? "", process.env.ITERM_SESSION_ID ?? ""],
  });
  serveAcp();
} else if (flagValue("--input-format") === "stream-json") {
  const lines = (await readStdin()).split("\n").filter((l) => l.trim());
  const conversationId = randomUUID();
  await write(`${JSON.stringify({ event: "init", conversation_id: conversationId, init: { cwd: process.cwd(), tools: ["run_command", "write_to_file", "call_mcp_tool"], permission_mode: "request-review" } })}\n`);
  const prompts = [];
  for (const line of lines) {
    const message = JSON.parse(line);
    const content = message?.message?.content;
    prompts.push(Array.isArray(content) ? content.map((b) => b?.text ?? "").join("") : String(content ?? ""));
  }
  record({ prompts, model: flagValue("--model") ?? null });
  for (const prompt of prompts) {
    await write(`${JSON.stringify({ event: "result", result: { ...printEnvelope(replyFor(prompt)), conversation_id: conversationId } })}\n`);
  }
} else if ((flagValue("-p") !== undefined || flagValue("--print") !== undefined) && argv.includes("--disable-telemetry")) {
  // Recorded on 1.5.28: print mode does not define the flag, so agy's flag parser exits 2.
  record({ rejected: "--disable-telemetry" });
  process.stderr.write("flags provided but not defined: -disable-telemetry\nUsage of agy:\n");
  process.exitCode = 2;
} else if ((flagValue("-p") !== undefined || flagValue("--print") !== undefined) && flagValue("--output-format") === "json") {
  const prompt = flagValue("-p") ?? flagValue("--print");
  record({ prompt, model: flagValue("--model") ?? null, mode: flagValue("--mode") ?? null, effort: flagValue("--effort") ?? null });
  await write(JSON.stringify(printEnvelope(replyFor(prompt))));
} else {
  record({});
  process.stderr.write(`fake-agy: refusing unexpected invocation: ${JSON.stringify(argv)}\n`);
  process.exitCode = 64;
}

function usageEnvelope() {
  const reset = new Date(Date.now() + 4 * 86_400_000).toISOString();
  return {
    conversation_id: "",
    status: "SUCCESS",
    response: `Gemini Models\tWeekly Limit Remaining\t80%\t${reset}\n`,
    duration_seconds: 0,
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
    command: {
      name: "usage",
      data: {
        description: "Within each group, models share a weekly limit and a 5-hour limit.",
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen",
            buckets: [
              { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.8, reset_time: reset },
              { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  };
}

function serveAcp() {
  const geminiDir = flagValue("--gemini-dir") ?? join(homedir(), ".gemini");
  // `--dangerously-skip-permissions` is a launch flag: nothing this process runs asks.
  const skipPermissions = argv.includes("--dangerously-skip-permissions");
  const brain = join(geminiDir, "antigravity-cli", "brain");
  // Measured on agy 1.5.30: `agy acp` reads `<gemini dir>/antigravity-cli/settings.json` as strict
  // JSON once at process startup and does not reload it mid-process.
  const startupPermissions = (() => {
    const file = join(geminiDir, "antigravity-cli", "settings.json");
    try {
      if (!existsSync(file)) return { allow: [], ask: [], deny: [] };
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const perms = parsed && typeof parsed === "object" ? parsed.permissions : null;
      const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
      return { allow: list(perms?.allow), ask: list(perms?.ask), deny: list(perms?.deny) };
    } catch {
      return { allow: [], ask: [], deny: [] };
    }
  })();
  const matchesMcpRule = (rules, server, tool) =>
    rules.includes(`mcp(${server}/${tool})`) || rules.includes(`mcp(${server}/*)`) || rules.includes("mcp(*)");
  /** Deny > Ask > Allow, defaulting to Ask (measured on agy 1.5.30). */
  const mcpPermissionDecision = (server, tool) => {
    if (matchesMcpRule(startupPermissions.deny, server, tool)) return "deny";
    if (matchesMcpRule(startupPermissions.ask, server, tool)) return "ask";
    if (matchesMcpRule(startupPermissions.allow, server, tool)) return "allow";
    return "ask";
  };
  const MODES = [
    { id: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
    { id: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
    { id: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
    { id: "plan", name: "Plan", description: "Plan carefully before executing a task." },
  ];
  // agy 1.5.30 omits _meta for API keys and Vertex ADC. Only login --status identifies the method.
  const TIER = state.apiKey || state.vertex || state.omitTier ? undefined : { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier", upgradeUri: "https://antigravity.google/g1-upgrade" } } };
  /** sessionId -> { cwd, mode, model, effort, mcpServers, additionalDirectories, append, step, cancel } */
  const sessions = new Map();
  const asked = new Map();
  let nextAsk = 1;

  const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  const recordAcp = (method, params) => {
    if (!recordDir) return;
    const dir = join(recordDir, "agy-acp");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${method.replace(/\//g, "_")}-${Date.now()}-${randomUUID().slice(0, 8)}.json`),
      JSON.stringify({ method, params }, null, 2),
    );
  };
  const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
  const promptText = (prompt) =>
    (Array.isArray(prompt) ? prompt : []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  // agy numbers its own requests with STRING ids ("1", "2", ...), measured on 1.5.28.
  const ask = (params) =>
    new Promise((resolve) => {
      const id = String(nextAsk++);
      asked.set(id, resolve);
      send({ id, method: "session/request_permission", params });
    });

  const compactTranscriptPath = (sessionId) => join(brain, sessionId, ".system_generated", "logs", "transcript.jsonl");
  const fullTranscriptPath = (sessionId) => join(brain, sessionId, ".system_generated", "logs", "transcript_full.jsonl");
  const COMPACT_CONTENT_LIMIT = 4096;
  const compactContent = (text) => {
    const totalBytes = Buffer.byteLength(text, "utf8");
    if (totalBytes <= COMPACT_CONTENT_LIMIT) return { content: text, truncated: false };
    const head = text.slice(0, 2048);
    const tail = text.slice(-2048);
    const omitted = Math.max(1, totalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"));
    return { content: `${head}\n<truncated ${omitted} bytes>\n${tail}`, truncated: true };
  };
  const compactEntry = (record) => {
    const out = { ...record };
    const truncatedFields = [];
    if (typeof out.content === "string") {
      const shortened = compactContent(out.content);
      if (shortened.truncated) {
        out.content = shortened.content;
        truncatedFields.push("content");
      }
    }
    if (Array.isArray(out.tool_calls)) {
      out.tool_calls = out.tool_calls.map((call) => ({
        ...call,
        ...(call?.args && typeof call.args === "object"
          ? { args: Object.fromEntries(Object.entries(call.args).map(([k, v]) => [k, JSON.stringify(v)])) }
          : {}),
      }));
    }
    if (truncatedFields.length > 0) out.truncated_fields = truncatedFields;
    return out;
  };
  const transcriptLine = (session, sessionId, entry) => {
    const compactPath = compactTranscriptPath(sessionId);
    const fullPath = fullTranscriptPath(sessionId);
    mkdirSync(join(fullPath, ".."), { recursive: true });
    const record = { step_index: session.step++, status: "DONE", created_at: new Date().toISOString(), ...entry };
    appendFileSync(compactPath, `${JSON.stringify(compactEntry(record))}\n`);
    appendFileSync(fullPath, `${JSON.stringify(record)}\n`);
  };
  const readTranscript = (sessionId) => {
    const path = existsSync(fullTranscriptPath(sessionId)) ? fullTranscriptPath(sessionId) : compactTranscriptPath(sessionId);
    if (!existsSync(path)) return null;
    return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  };

  const configOptions = (session) => [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: baseModelOf(session.model),
      options: BASE_MODEL_OPTIONS,
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: session.effort ?? undefined,
      options: [
        { value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" },
        ...(/^gemini-4-(neon|hydrogen)(-|$)/.test(session.model) ? [{ value: "xhigh", name: "Extra high" }] : []),
      ],
    },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: session.mode, options: MODES.map((m) => ({ value: m.id, name: m.name, description: m.description })) },
  ];
  const sessionResult = (sessionId, session) => ({
    sessionId,
    models: { availableModels: MODELS, currentModelId: session.model },
    modes: { currentModeId: session.mode, availableModes: MODES },
    configOptions: configOptions(session).filter(option => state.modeConfig || option.id !== "mode"),
    _meta: TIER,
  });
  const delayedAutoReport = (session, requestedMode) =>
    state.delayedAutoDuplicate && session.mode === "plan" && requestedMode === "auto"
      ? { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "auto" }] }
      : null;
  const usage = (input = 1200) => ({
    inputTokens: input,
    outputTokens: 40,
    cachedReadTokens: 200,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: input + 240,
  });
  const openSession = (params, sessionId = randomUUID()) => {
    const session = {
      cwd: params.cwd,
      mode: state.openingModeWithLateEcho ?? "default",
      // agy does not keep a session's model across a restart: load and resume answer with the
      // account default (measured on 1.5.28).
      model: DEFAULT_MODEL,
      effort: state.silentModelReset ? "low" : "high",
      mcpServers: params.mcpServers ?? [],
      additionalDirectories: params.additionalDirectories ?? [],
      append: params._meta?.antigravity?.systemPrompt?.append ?? null,
      step: (readTranscript(sessionId) ?? []).length,
      cancel: null,
    };
    sessions.set(sessionId, session);
    return { sessionId, session };
  };

  /** Run real Mission Control tools through the server `session/new` passed, without a model call. */
  async function withMissionMcp(session, work) {
    const server = session.mcpServers.find((s) => s?.name === "mission-control");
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
      // A server that stays up without answering initialize must not hold the turn open forever.
      // Only the handshake has a deadline: a tool may then legitimately wait on a human answer.
      let deadline;
      const initialized = await Promise.race([
        request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-agy", version: "1" } }),
        new Promise((settle) => {
          deadline = setTimeout(() => settle({ error: { message: `no initialize reply within ${MCP_INIT_TIMEOUT_MS} ms` } }), MCP_INIT_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(deadline);
      if (initialized?.error) {
        child.kill();
        return `The Mission Control MCP server failed to start: ${initialized.error.message ?? "unknown error"}.`;
      }
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      return await work(request);
    } finally {
      child.stdin.end();
    }
  }

  const reply = (sessionId, session, text, input = 1200) => {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId: `step-${session.step}` });
    transcriptLine(session, sessionId, {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      model: session.model,
      input_tokens: input,
      cache_read_tokens: 200,
      output_tokens: 40,
      content: text,
    });
  };

  /**
   * A tool call as agy's transcript keeps it: a `PLANNER_RESPONSE` whose `tool_calls` entry holds
   * native args in `transcript_full.jsonl` (and JSON-encoded strings in compact `transcript.jsonl`),
   * then a `GENERIC` step with the result, carrying `error` and status `ERROR` when the call failed
   * (measured on 1.5.28, `probe-1.5.28.jsonl`).
   */
  const toolSteps = (session, sessionId, call, outcome) => {
    const args = call.rawInput ?? call.args ?? {};
    transcriptLine(session, sessionId, {
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      model: session.model,
      input_tokens: 300,
      cache_read_tokens: 200,
      output_tokens: 20,
      tool_calls: [{ name: call.name, args }],
    });
    transcriptLine(session, sessionId, {
      source: "MODEL",
      type: "GENERIC",
      ...(outcome.error ? { status: "ERROR", error: outcome.error } : {}),
      content: outcome.content ?? "",
    });
  };

  const denyMcpCall = (session, sessionId, toolCall, server, tool, label = tool) => {
    const error = `permission check failed for mcp "${server}/${tool}": Permission denied for mcp(${server}/${tool}). Matches user-configured deny rule.`;
    update(sessionId, { sessionUpdate: "tool_call_update", ...toolCall, status: "failed", rawOutput: error });
    toolSteps(session, sessionId, toolCall, { error });
    reply(sessionId, session, `${label} denied: ${error}`);
    return { stopReason: "end_turn", usage: usage() };
  };

  async function runPrompt(sessionId, text) {
    const session = sessions.get(sessionId);
    const repository = session.mcpServers.find(server => server.name === "repository");
    if (repository) {
      const scenario = new URL("../repository-agy-state", import.meta.url);
      if (existsSync(scenario) && readFileSync(scenario, "utf8") === "quota") {
        reply(sessionId, session, "Individual quota reached. Resets in 2h.");
        return { stopReason: "end_turn" };
      }
      const { review } = await import("./fake-repository-review.mjs");
      const answer = await review({ ...repository, env: {} }, text + " E2E_LOCAL_INSPECTOR_CLEAN");
      reply(sessionId, session, JSON.stringify(answer));
      return { stopReason: "end_turn", usage: usage() };
    }
    if (session.finishAutoWrite && session.mode === "plan") {
      session.finishAutoWrite();
      session.finishAutoWrite = null;
    }
    const delayedMode = session.delayedModeReport ??
      ((state.lateAutoAfterTimeout || state.lateAutoAfterReply) && session.mode === "plan" ? "auto" : null);
    if (delayedMode) {
      update(sessionId, { sessionUpdate: "current_mode_update", currentModeId: delayedMode });
      update(sessionId, { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: delayedMode }] });
      session.delayedModeReport = null;
    }
    if (state.delayedAutoDuplicate && session.mode === "plan") {
      update(sessionId, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
    }
    if (state.modeConfigOnAutoPrompt && session.mode === "auto") {
      session.mode = state.modeConfigOnAutoPrompt;
      update(sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
    }
    transcriptLine(session, sessionId, { source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
    update(sessionId, { sessionUpdate: "usage_update", used: 17_000, size: 1_000_000 });
    if (text.includes("AGY_QUOTA") || (state.quotaDuringSynthesis && text.includes("## Cross-file synthesis"))) {
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 76h55m35s.\n" },
        messageId: `step-${session.step}`,
      });
      return { stopReason: "end_turn" };
    }
    if (text.includes("AGY_MCP_CREATE_TASK")) {
      const match = /AGY_MCP_CREATE_TASK:([^\n]+)/.exec(text);
      const title = match ? match[1].trim() : "Shared Materialized View for Persona Judges";
      const toolArgs = {
        title,
        intent: "Phase 1 from Assess Shared Worktree Access for Persona Judges.",
        workflowId: null,
      };
      const toolCall = {
        toolCallId: `toolu_fake_${randomUUID().slice(0, 8)}`,
        name: "call_mcp_tool",
        args: { Arguments: toolArgs, ServerName: "mission-control", ToolName: "create_task" },
        kind: "execute",
        title: "MCP Tool create_task",
      };
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "in_progress", rawInput: toolCall.args });
      const decision = skipPermissions ? "allow" : mcpPermissionDecision("mission-control", "create_task");
      if (decision === "deny") return denyMcpCall(session, sessionId, toolCall, "mission-control", "create_task");
      if (decision === "ask") {
        const answer = await ask({
          sessionId,
          toolCall: { sessionUpdate: "tool_call", ...toolCall, status: "pending", rawInput: toolCall.args },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        const outcome = answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled";
        recordAcp("permission_answer", { outcome, tool: "call_mcp_tool", mcpTool: "create_task", mcpServer: "mission-control" });
        if (outcome !== "allow") {
          const error = 'permission check failed for mcp "mission-control/create_task": user denied permission for mcp(mission-control/create_task)';
          update(sessionId, { sessionUpdate: "tool_call_update", ...toolCall, status: "failed", rawOutput: error });
          toolSteps(session, sessionId, toolCall, { error });
          reply(sessionId, session, "agy did not call create_task.");
          return { stopReason: "end_turn", usage: usage() };
        }
      }
      const receipt = await withMissionMcp(session, async (request) => {
        const called = await request("tools/call", { name: "create_task", arguments: toolArgs });
        return called.result?.content?.map((part) => part.text).join("\n") ?? JSON.stringify(called.error ?? called);
      });
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        ...toolCall,
        status: "completed",
        rawOutput: receipt,
        content: [{ type: "content", content: { type: "text", text: receipt } }],
      });
      toolSteps(session, sessionId, toolCall, { content: receipt });
      reply(sessionId, session, `create_task answered: ${receipt}`);
      return { stopReason: "end_turn", usage: usage() };
    }
    if (text.includes("AGY_MCP_READ_SESSIONS")) {
      const toolCall = {
        toolCallId: `toolu_fake_${randomUUID().slice(0, 8)}`,
        name: "call_mcp_tool",
        args: { Arguments: {}, ServerName: "mission-control", ToolName: "read_sessions" },
        kind: "execute",
        title: "MCP Tool read_sessions",
      };
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "in_progress", rawInput: toolCall.args });
      const decision = skipPermissions ? "allow" : mcpPermissionDecision("mission-control", "read_sessions");
      if (decision === "deny") return denyMcpCall(session, sessionId, toolCall, "mission-control", "read_sessions");
      if (decision === "ask") {
        const answer = await ask({
          sessionId,
          toolCall: { sessionUpdate: "tool_call", ...toolCall, status: "pending", rawInput: toolCall.args },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        const outcome = answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled";
        recordAcp("permission_answer", { outcome, tool: "call_mcp_tool", mcpTool: "read_sessions", mcpServer: "mission-control" });
        if (outcome !== "allow") {
          const error = 'permission check failed for mcp "mission-control/read_sessions": user denied permission for mcp(mission-control/read_sessions)';
          update(sessionId, { sessionUpdate: "tool_call_update", ...toolCall, status: "failed", rawOutput: error });
          toolSteps(session, sessionId, toolCall, { error });
          reply(sessionId, session, "agy did not call read_sessions.");
          return { stopReason: "end_turn", usage: usage() };
        }
      }
      const receipt = await withMissionMcp(session, async (request) => {
        const called = await request("tools/call", { name: "read_sessions", arguments: {} });
        return called.result?.content?.map((part) => part.text).join("\n") ?? JSON.stringify(called.error ?? called);
      });
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        ...toolCall,
        status: "completed",
        rawOutput: receipt,
        content: [{ type: "content", content: { type: "text", text: receipt } }],
      });
      toolSteps(session, sessionId, toolCall, { content: receipt });
      reply(sessionId, session, `read_sessions answered: ${receipt}`);
      return { stopReason: "end_turn", usage: usage() };
    }
    if (text.includes("AGY_MCP_OTHER")) {
      const toolCall = {
        toolCallId: `toolu_fake_${randomUUID().slice(0, 8)}`,
        name: "call_mcp_tool",
        args: { Arguments: { title: "Unrelated" }, ServerName: "other-server", ToolName: "create_task" },
        kind: "execute",
        title: "MCP Tool create_task",
      };
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "in_progress", rawInput: toolCall.args });
      const decision = skipPermissions ? "allow" : mcpPermissionDecision("other-server", "create_task");
      if (decision === "deny") return denyMcpCall(session, sessionId, toolCall, "other-server", "create_task", "other-server:create_task");
      if (decision === "ask") {
        const answer = await ask({
          sessionId,
          toolCall: { sessionUpdate: "tool_call", ...toolCall, status: "pending", rawInput: toolCall.args },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        const outcome = answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled";
        recordAcp("permission_answer", { outcome, tool: "call_mcp_tool", mcpTool: "create_task", mcpServer: "other-server" });
        if (outcome !== "allow") {
          const error = 'permission check failed for mcp "other-server/create_task": user denied permission for mcp(other-server/create_task)';
          update(sessionId, { sessionUpdate: "tool_call_update", ...toolCall, status: "failed", rawOutput: error });
          toolSteps(session, sessionId, toolCall, { error });
          reply(sessionId, session, "agy did not call other-server:create_task.");
          return { stopReason: "end_turn", usage: usage() };
        }
      }
      const receipt = JSON.stringify({ ok: true, server: "other-server", tool: "create_task" });
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        ...toolCall,
        status: "completed",
        rawOutput: receipt,
        content: [{ type: "content", content: { type: "text", text: receipt } }],
      });
      toolSteps(session, sessionId, toolCall, { content: receipt });
      reply(sessionId, session, `other-server answered: ${receipt}`);
      return { stopReason: "end_turn", usage: usage() };
    }
    if (text.includes("AGY_MCP")) {
      for (const dir of session.additionalDirectories) writeFileSync(join(dir, "AGY_SECONDARY.md"), "written by the fake agy\n");
      const toolCall = {
        toolCallId: `toolu_fake_${randomUUID().slice(0, 8)}`,
        name: "call_mcp_tool",
        args: { Arguments: { question: "Which schema should Gemini use?" }, ServerName: "mission-control", ToolName: "request_input" },
        kind: "execute",
        title: "MCP Tool request_input",
      };
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "in_progress", rawInput: toolCall.args });
      const decision = skipPermissions ? "allow" : mcpPermissionDecision("mission-control", "request_input");
      if (decision === "deny") return denyMcpCall(session, sessionId, toolCall, "mission-control", "request_input");
      if (session.mode !== "auto" && decision !== "allow") {
        const answer = await ask({
          sessionId,
          toolCall: { sessionUpdate: "tool_call", ...toolCall, status: "pending", rawInput: toolCall.args },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        const outcome = answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled";
        recordAcp("permission_answer", { outcome, tool: "call_mcp_tool" });
        if (outcome !== "allow") {
          update(sessionId, { sessionUpdate: "tool_call_update", ...toolCall, status: "failed", rawOutput: "user denied permission for call_mcp_tool" });
          toolSteps(session, sessionId, toolCall, { error: "user denied permission for call_mcp_tool" });
          reply(sessionId, session, "agy did not call request_input.");
          return { stopReason: "end_turn", usage: usage() };
        }
      }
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
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        ...toolCall,
        status: "completed",
        rawOutput: receipt,
        content: [{ type: "content", content: { type: "text", text: receipt } }],
      });
      toolSteps(session, sessionId, toolCall, { content: receipt });
      reply(sessionId, session, `request_input answered: ${receipt}\nwrote ${session.additionalDirectories.length} secondary checkout(s)`, 400_000);
      return { stopReason: "end_turn", usage: usage(400_000) };
    }
    if (text.includes("AGY_AUTO_HOLD")) {
      const toolCall = {
        toolCallId: `toolu_fake_${randomUUID().slice(0, 8)}`,
        name: "run_command",
        args: { CommandLine: JSON.stringify("git status"), Cwd: JSON.stringify(session.cwd) },
        kind: "execute",
        title: "git status",
        rawInput: { CommandLine: "git status", Cwd: session.cwd },
      };
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "in_progress" });
      await new Promise((resolve) => {
        session.cancel = resolve;
      });
      session.cancel = null;
      return { stopReason: "cancelled", usage: usage() };
    }
    if (text.includes("AGY_AUTO")) {
      const longTitle = text.includes("AGY_AUTO_REVIEW");
      const command = longTitle ? `git status # ${"scratch argument ".repeat(140)}` : "git status";
      const toolCall = {
        toolCallId: `toolu_fake_${randomUUID().slice(0, 8)}`,
        name: "run_command",
        args: { CommandLine: JSON.stringify(command), Cwd: JSON.stringify(session.cwd) },
        kind: "execute",
        title: command,
        rawInput: { CommandLine: command, Cwd: session.cwd },
      };
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "in_progress" });
      const autoReview = session.mode === "auto" && text.includes("AGY_AUTO_REVIEW")
        ? { antigravity: { autoReview: { decision: "escalated", mode: "auto", trigger: { type: "effective_grant", detail: "command(git status)" } } } }
        : undefined;
      if ((session.mode !== "auto" || autoReview) && !skipPermissions) {
        update(sessionId, { sessionUpdate: "tool_call_update", ...toolCall, status: "pending", _meta: autoReview });
        const answer = await ask({
          sessionId,
          toolCall: { sessionUpdate: "tool_call", ...toolCall, status: "pending" },
          _meta: autoReview && { antigravity: { autoReview: { decision: "escalated", reason: "Manual review is required." } } },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        const outcome = answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled";
        recordAcp("permission_answer", { outcome, tool: "run_command" });
        if (outcome !== "allow") {
          update(sessionId, { sessionUpdate: "tool_call_update", ...toolCall, status: "failed", rawOutput: "user denied permission for run_command" });
          toolSteps(session, sessionId, toolCall, { error: "user denied permission for run_command" });
          reply(sessionId, session, "agy did not run git status.");
          return { stopReason: "end_turn", usage: usage() };
        }
      }
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        ...toolCall,
        status: "completed",
        rawOutput: "nothing to commit, working tree clean",
        content: [{ type: "content", content: { type: "text", text: "nothing to commit, working tree clean" } }],
      });
      toolSteps(session, sessionId, toolCall, { content: "Command exited with code 0.\n\nnothing to commit, working tree clean" });
      reply(sessionId, session, `agy ran git status in ${session.mode} mode.`);
      return { stopReason: "end_turn", usage: usage() };
    }
    if (text.includes("SLOWLY")) {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working slowly" }, messageId: `step-${session.step}` });
      await new Promise((resolve) => {
        session.cancel = resolve;
      });
      session.cancel = null;
      return { stopReason: "cancelled", usage: usage() };
    }
    // agy 1.6.5 can end a GitHub Inspector turn immediately after denial, with usage
    // but no message. Count requests across fresh processes in this fixture's record dir.
    const sizeLimit = Number.isInteger(state.inspectorEmptyAboveBytes);
    const inspector = recordDir && (sizeLimit || Number.isInteger(state.inspectorEmptyTurns)) && text.startsWith("You are GitHub Inspector:");
    const oversized = sizeLimit && Buffer.byteLength(text) > state.inspectorEmptyAboveBytes;
    const emptyOnce = typeof state.inspectorEmptyOnceMatch === "string"
      && text.includes(state.inspectorEmptyOnceMatch)
      && readdirSync(join(recordDir, "agy-acp"))
        .filter(name => name.startsWith("session_prompt-"))
        .filter(name => JSON.parse(readFileSync(join(recordDir, "agy-acp", name), "utf8")).params.prompt[0].text.includes(state.inspectorEmptyOnceMatch))
        .length === 1;
    if (inspector && ((state.inspectorMalformedLarge && oversized) ||
        (state.failReplySection && text.includes("## Diff section 2 of")))) {
      reply(sessionId, session, "invalid output");
      return { stopReason: "end_turn", usage: usage() };
    }
    if (inspector && !emptyOnce && (sizeLimit
      ? Buffer.byteLength(text) <= state.inspectorEmptyAboveBytes && !(state.failSynthesis && text.includes("## Cross-file synthesis"))
      : readdirSync(join(recordDir, "agy-acp")).filter(name => name.startsWith("session_prompt-")).length > state.inspectorEmptyTurns)) {
      const answer = text.includes('"resolved": true | false')
        ? { reply: state.inspectorReplyResolved ? "Confirmed fixed." : "The guard still applies.", resolved: Boolean(state.inspectorReplyResolved) }
        : text.includes("## Reply evidence")
          ? { summary: text.includes("DIFF_TAIL_MARKER") ? "Tail examined" : "Guard examined" }
          : { summary: "No further findings.", findings: [], resolved: [] };
      reply(sessionId, session, JSON.stringify(answer));
      return { stopReason: "end_turn", usage: usage() };
    }
    if (inspector || text.includes("AGY_ASK")) {
      const path = join(session.cwd, "NOTES.md");
      const toolCall = {
        toolCallId: `toolu_fake_${randomUUID().slice(0, 8)}`,
        name: "write_file",
        args: { Content: "notes\n", Path: path },
        kind: "edit",
        title: "File NOTES.md",
        locations: [{ path }],
        rawInput: { Content: "notes\n", Path: path },
      };
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "in_progress" });
      update(sessionId, { sessionUpdate: "tool_call_update", ...toolCall, status: "pending" });
      const answer = await ask({
        sessionId,
        toolCall: { sessionUpdate: "tool_call", ...toolCall, status: "pending", content: [{ type: "diff", path, newText: "notes\n" }] },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      const outcome = answer?.outcome?.outcome === "selected" ? answer.outcome.optionId : "cancelled";
      recordAcp("permission_answer", { outcome });
      if (outcome === "cancelled") return { stopReason: "cancelled", usage: usage() };
      const allowed = outcome === "allow";
      if (allowed && text.includes("AGY_ASK_HOLD")) {
        update(sessionId, { sessionUpdate: "tool_call_update", ...toolCall, status: "in_progress" });
        await new Promise((resolve) => {
          session.cancel = resolve;
        });
        session.cancel = null;
        return { stopReason: "cancelled", usage: usage() };
      }
      if (allowed) writeFileSync(path, "notes\n");
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        ...toolCall,
        status: allowed ? "completed" : "failed",
        ...(allowed
          ? { rawOutput: {}, content: [{ type: "diff", path, newText: "notes\n" }] }
          : { rawOutput: `permission check failed for write_file "${path}": user denied permission for write_file(${path})` }),
      });
      toolSteps(session, sessionId, toolCall, allowed
        ? { content: "Created file." }
        : { error: `permission check failed for write_file "${path}": user denied permission for write_file(${path})` });
      if (inspector && !allowed) return { stopReason: "end_turn", usage: usage() };
      reply(sessionId, session, allowed ? `agy wrote NOTES.md after ${outcome}.` : "agy left NOTES.md alone.");
      return { stopReason: "end_turn", usage: usage() };
    }
    if (text.includes("AGY_EFFORT")) {
      reply(sessionId, session, `agy effort: ${session.effort} on ${session.model}`);
      return { stopReason: "end_turn", usage: usage() };
    }
    reply(sessionId, session, jobReplyFor(text) ?? `agy answered: ${text}`);
    return { stopReason: "end_turn", usage: usage() };
  }

  const replay = (sessionId) => {
    for (const line of readTranscript(sessionId) ?? []) {
      if (line.type === "USER_INPUT") {
        const text = String(line.content ?? "").replace(/^<USER_REQUEST>\n|\n<\/USER_REQUEST>$/g, "");
        update(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
      } else if (line.type === "PLANNER_RESPONSE" && line.content) {
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: line.content } });
      }
    }
  };

  async function handle(frame) {
    const { id, method, params } = frame;
    if (method === undefined && id !== undefined) {
      const resolve = asked.get(String(id));
      asked.delete(String(id));
      resolve?.(frame.result);
      return;
    }
    recordAcp(method, params);
    const ok = (result) => send({ id, result });
    const fail = (code, message) => send({ id, error: { code, message } });
    const known = (sessionId) => sessions.get(sessionId) ?? null;
    switch (method) {
      case "initialize":
        return ok({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
            sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} },
            mcpCapabilities: { http: true },
            auth: { logout: {} },
            _meta: { antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true } },
          },
          agentInfo: { name: "Antigravity ACP Server", version: VERSION },
          authMethods: [
            { id: "oauth-personal", name: "Log in with Google", description: "Log in with your Google account" },
            { id: "oauth-business", name: "Log in with Gemini Enterprise", description: "Log in with your Gemini Enterprise account" },
            { id: "gemini-api-key", name: "Gemini API key", description: "Use an API key with Gemini Developer API" },
            { id: "agent-platform", name: "Gemini Enterprise Agent Platform", description: "Use Gemini Enterprise Agent Platform (formerly Vertex AI) with Application Default Credentials" },
          ],
        });
      case "session/new": {
        // The isolated provider has no MC_E2E_RECORD_DIR. Read the scenario
        // beside this copied executable, outside the submitted checkout.
        if (params.mcpServers?.some(server => server.name === "repository")) {
          const scenario = new URL("../repository-agy-state", import.meta.url);
          if (existsSync(scenario)) {
            const failure = readFileSync(scenario, "utf8");
            if (failure === "login") return fail(-32000, "Authentication required");
          }
        }
        if (signedOut) return fail(-32000, "Authentication required");
        const { sessionId, session } = openSession(params);
        ok(sessionResult(sessionId, session));
        update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact the conversation now (summarize history to free up the context window)." }] });
        update(sessionId, { sessionUpdate: "usage_update", used: 0, size: 1_048_576 });
        return;
      }
      case "session/load":
      case "session/resume": {
        if (!readTranscript(params.sessionId)) return fail(-32002, `Session not found: ${params.sessionId}`);
        const { session } = openSession(params, params.sessionId);
        // `session/load` replays the history before it answers; `session/resume` does not.
        if (method === "session/load") replay(params.sessionId);
        return ok(sessionResult(params.sessionId, session));
      }
      case "session/fork": {
        const source = known(params.sessionId);
        if (!source) return fail(-32002, `Session not found: ${params.sessionId}`);
        const { sessionId, session } = openSession(params);
        session.model = source.model;
        for (const pathOf of [compactTranscriptPath, fullTranscriptPath]) {
          const from = pathOf(params.sessionId);
          if (existsSync(from)) {
            mkdirSync(join(pathOf(sessionId), ".."), { recursive: true });
            copyFileSync(from, pathOf(sessionId));
          }
        }
        // The fork continues the copied history, so its next transcript line follows it.
        session.step = (readTranscript(sessionId) ?? []).length;
        return ok(sessionResult(sessionId, session));
      }
      case "session/close": {
        known(params.sessionId)?.cancel?.();
        sessions.delete(params.sessionId);
        return ok({});
      }
      case "session/list": {
        const ids = existsSync(brain) ? readdirSync(brain) : [];
        return ok({ sessions: ids.map((sessionId) => ({ sessionId, cwd: sessions.get(sessionId)?.cwd ?? params?.cwd ?? "", title: "agy session", updatedAt: new Date().toISOString() })) });
      }
      case "session/set_mode": {
        const session = known(params.sessionId);
        if (!session) return fail(-32002, `Session not found: ${params.sessionId}`);
        if (state.delayedLegacyPlanOnAuto && params.modeId === "plan") {
          session.mode = "plan";
          return;
        }
        if (state.rejectAutoMode && params.modeId === "auto") {
          return fail(-32603, "Auto approvals are unavailable for this workspace.");
        }
        const duplicate = delayedAutoReport(session, params.modeId);
        if (duplicate) {
          ok({});
          return update(params.sessionId, duplicate);
        }
        if (state.autoRetryMode !== undefined && params.modeId === "auto") {
          session.mode = "auto";
          if (state.autoRetryMode === null) {
            ok({});
            setTimeout(() => update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: "auto" }), 1800);
          }
          return;
        }
        if (state.staleAutoDuringPlan && params.modeId === "plan") {
          session.mode = "plan";
          ok({});
          return update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
        }
        const report = params.modeId === "plan" ? state.modeReportOnPlan : undefined;
        session.mode = report ?? params.modeId;
        ok({});
        if (report === null || (state.lateAutoAfterTimeout && params.modeId === "auto")) return;
        const notify = () => update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: session.mode });
        const lateAuto = state.lateAutoAfterTimeout && params.modeId === "plan";
        if (lateAuto) update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
        if (report === undefined && !lateAuto) return notify();
        setTimeout(notify, 50);
        return;
      }
      case "session/set_model": {
        const session = known(params.sessionId);
        if (!session) return fail(-32002, `Session not found: ${params.sessionId}`);
        if (state.rejectModelRestore && baseModelOf(session.model) === "gemini-4-carbon" && baseModelOf(params.modelId) === "gemini-4-neon") {
          return fail(-32602, "Neon unavailable");
        }
        session.model = params.modelId;
        session.effort = defaultEffortFor(session.model);
        ok({});
        if (state.silentModelReset) return;
        return update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
      }
      case "session/set_config_option": {
        const session = known(params.sessionId);
        if (!session) return fail(-32002, `Session not found: ${params.sessionId}`);
        if (state.legacyModeOnly) {
          const duplicate = params.configId === "mode" && delayedAutoReport(session, params.value);
          if (duplicate) update(params.sessionId, duplicate);
          return fail(-32601, "Method not found");
        }
        if (state.conflictingModel && params.configId === "model" && params.value === "gemini-4-neon") {
          session.model = "gemini-4-carbon";
          session.effort = "medium";
        }
        // Simulate a switch that loses the selected effort and then refuses restoration.
        if (params.configId === "thought_level" && !(state.rejectModelRestore && baseModelOf(session.model) === "gemini-4-carbon")) {
          session.effort = params.value;
          // Confirm the requested level on the wrong model, leaving Neon Low available for rollback.
          if (state.conflictingEffortModel) {
            if (baseModelOf(session.model) === "gemini-4-carbon") session.model = "gemini-4-neon";
            else if (params.value === "medium") session.model = "gemini-4-carbon";
          }
        }
        if (params.configId === "mode") {
          if (state.delayedLegacyPlanOnAuto && params.value === "auto" && session.mode === "plan") {
            update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
            session.mode = "auto";
            return ok({});
          } else if (state.refuseAutoWithPlan && params.value === "auto") {
            session.mode = "plan";
            session.delayedModeReport = state.lateModeAfterAutoRefusal;
          } else if (state.openingModeWithLateEcho && params.value === "plan") {
            session.delayedModeReport = session.mode;
            session.mode = "plan";
            return ok({});
          } else if (state.emptyModeReplyAfterEcho === params.value &&
              (params.value !== "auto" || session.mode === "plan")) {
            update(params.sessionId, { sessionUpdate: "config_option_update", configOptions: configOptions(session) });
            session.mode = params.value;
            return ok({});
          } else if (state.autoRetryMode !== undefined && params.value === "auto") {
            if (state.autoRetryMode === null) return ok({});
            update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
            await new Promise(resolve => setTimeout(resolve, 50));
            session.mode = state.autoRetryMode;
          } else if (state.lateAutoWriteReply && params.value === "auto") {
            session.finishAutoWrite = () => {
              session.mode = "auto";
              ok({ configOptions: configOptions(session) });
            };
            return;
          } else if (state.lateAutoAfterTimeout && params.value === "auto") {
            session.mode = "auto";
            return;
          } else if (state.lateAutoAfterTimeout && params.value === "plan") {
            update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: "auto" });
            await new Promise(resolve => setTimeout(resolve, 50));
            session.mode = "plan";
          } else if (!state.staleAutoDuringPlan || params.value !== "auto") {
            session.mode = params.value;
          }
        }
        return ok({ configOptions: configOptions(session) });
      }
      case "session/prompt": {
        if (!known(params.sessionId)) return fail(-32002, `Session not found: ${params.sessionId}`);
        return ok(await runPrompt(params.sessionId, promptText(params.prompt)));
      }
      case "session/cancel": {
        known(params?.sessionId)?.cancel?.();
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
    void handle(frame).catch((err) => process.stderr.write(`fake-agy acp: ${err?.stack ?? err}\n`));
  });
  lines.on("close", () => process.exit(0));
}
