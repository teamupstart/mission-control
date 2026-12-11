/**
 * The voice practice agent: a scripted stand-in for the `claude` binary that answers the
 * operator during the voice practice tour without a model.
 *
 * The Agent SDK runtime starts it exactly as it starts Claude Code (see
 * `voicePracticeAgentPath` and the practice branch of the Claude driver), and it speaks the
 * same stream-json control protocol: a `system/init`, then one `assistant` and one `result`
 * per turn, with the transcript written to the file the dashboard reads. Questions and spoken
 * answers go through Mission Control's own MCP server, started from the `--mcp-config` the SDK
 * passes, so the question card and the spoken reply the operator practises with are the real
 * ones. Derived from demo mode's player (`scripts/demo/fake-claude.mjs`); this one ships in the
 * app, so it has no scenarios and never writes outside its own transcript.
 *
 * Bundled to `dist/server/voice-practice-agent.mjs` by `npm run build:voice-practice-agent`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { claudeProjectDir } from "../harness/claude/project-dir.ts";
import {
  answeredReply, asksForQuestion, greeting, practiceIdentity, PRACTICE_QUESTION, readPracticeTurn, receiptLine, replyTo,
} from "./agent-script.ts";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
interface McpResult { result?: { content?: { text?: string }[]; isError?: boolean }; error?: { message?: string } }

function argvValue(flag: string): string | undefined {
  for (const [index, arg] of process.argv.entries()) {
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
    if (arg === flag) return process.argv[index + 1];
  }
  return undefined;
}

const RESUMED = argvValue("--resume") || null;
const SESSION_ID = RESUMED ?? randomUUID();
const MODEL = argvValue("--model") ?? "voice-practice";
const transcriptDir = claudeProjectDir(realpathSync(process.cwd()));
mkdirSync(transcriptDir, { recursive: true });
const transcriptPath = join(transcriptDir, `${SESSION_ID}.jsonl`);
if (!existsSync(transcriptPath)) writeFileSync(transcriptPath, "");

let record = readFileSync(transcriptPath, "utf8").split("\n").filter(line => line.trim()).length;
function append(role: "user" | "assistant", content: string | Block[] | unknown[], final = false): void {
  record += 1;
  appendFileSync(transcriptPath, `${JSON.stringify({
    type: role, uuid: `${role}-${record}-${SESSION_ID}`, sessionId: SESSION_ID, timestamp: new Date().toISOString(),
    // `end_turn` marks a turn's written final, as Claude writes it: without it the daemon's reply
    // reader (`decodeClaudeRecord`) never settles the reply, so its spoken takeaway never plays.
    message: { role, content, ...(role === "assistant" ? { model: MODEL } : {}), ...(final ? { stop_reason: "end_turn" } : {}) },
  })}\n`);
}

function emit(frame: unknown): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

/** Write the turn's final reply: every `say` ends its turn. */
function say(text: string): void {
  const content: Block[] = [{ type: "text", text }];
  append("assistant", content, true);
  emit({ type: "assistant", session_id: SESSION_ID, message: { role: "assistant", content } });
}

let turns = 0;
function finishTurn(): void {
  turns += 1;
  emit({ type: "result", subtype: "success", session_id: SESSION_ID, num_turns: turns, uuid: randomUUID(), total_cost_usd: 0 });
}

// --- Mission Control's MCP server, started once on first use -----------------------------

let mcp: { child: ChildProcessWithoutNullStreams; call(name: string, args: unknown): Promise<string> } | null = null;

function missionDescriptor(): { command: string; args?: string[]; env?: Record<string, string> } | null {
  const raw = argvValue("--mcp-config");
  if (!raw) return null;
  try {
    const config = JSON.parse(raw.trim().startsWith("{") ? raw : readFileSync(raw, "utf8")) as
      { mcpServers?: Record<string, { command: string; args?: string[]; env?: Record<string, string> }> };
    return config.mcpServers?.["mission-control"] ?? null;
  } catch {
    return null;
  }
}

/** How long the MCP server has to answer `initialize`. */
const MCP_INITIALIZE_MS = 10_000;

async function missionTools(): Promise<typeof mcp> {
  if (mcp) return mcp;
  const descriptor = missionDescriptor();
  if (!descriptor) return null;
  const child = spawn(descriptor.command, descriptor.args ?? [], {
    cwd: process.cwd(), env: { ...process.env, ...descriptor.env }, stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map<number, (message: McpResult) => void>();
  const settleAll = (reason: string) => {
    for (const settle of pending.values()) settle({ error: { message: reason } });
    pending.clear();
    mcp = null;
  };
  child.on("error", error => settleAll(String(error)));
  child.on("exit", code => settleAll(`Mission Control's MCP server exited with code ${code}`));
  child.stderr.resume();
  createInterface({ input: child.stdout }).on("line", line => {
    let message: McpResult & { id?: number };
    try { message = JSON.parse(line) as typeof message; } catch { return; }
    if (typeof message.id === "number") {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  let sequence = 0;
  // No deadline: `request_input` waits on a person.
  const request = (method: string, params: unknown) => new Promise<McpResult>(resolve => {
    const id = ++sequence;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  // Starting the server is bounded, unlike a tool call: a server that never answers would otherwise
  // hold every later turn behind this one.
  let late: ReturnType<typeof setTimeout> | undefined;
  const opened = await Promise.race([
    request("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "voice-practice-agent", version: "1" },
    }),
    new Promise<McpResult>(resolve => {
      late = setTimeout(() => resolve({ error: { message: "Mission Control's MCP server did not start in time" } }), MCP_INITIALIZE_MS);
      late.unref();
    }),
  ]);
  clearTimeout(late);
  if (opened.error) {
    child.kill();
    return null;
  }
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  mcp = {
    child,
    async call(name, args) {
      const called = await request("tools/call", { name, arguments: args });
      const text = called.result?.content?.map(part => part.text ?? "").join("\n") ?? "";
      if (called.error || called.result?.isError) throw new Error(text || called.error?.message || `${name} failed`);
      return text;
    },
  };
  return mcp;
}

// --- one turn at a time ---------------------------------------------------------------------

let identity: ReturnType<typeof practiceIdentity> = null;
let turnOpen = false;

/** Give the spoken takeaway through `spoken_reply`, then write the reply with any receipt it asks for. */
async function answer(requestId: string | null, written: string, takeaway: string): Promise<void> {
  let receipt: string | null = null;
  if (requestId) {
    try {
      const tools = await missionTools();
      const text = await tools?.call("spoken_reply", { requestId, kind: "information", takeaway });
      receipt = text ? receiptLine(text) : null;
    } catch {
      // A spoken reply that could not be filed still leaves the written one.
    }
  }
  say(receipt ? `${written}\n\n${receipt}` : written);
}

async function ask(): Promise<void> {
  const tools = await missionTools();
  if (!tools) {
    say("I can't ask a question here: this session has no Mission Control tools.");
    return;
  }
  const toolId = `ask-${randomUUID()}`;
  const input = { ...PRACTICE_QUESTION, options: PRACTICE_QUESTION.options.map(option => ({ ...option })) };
  const content: Block[] = [{ type: "tool_use", id: toolId, name: "mcp__mission-control__request_input", input }];
  append("assistant", content);
  emit({ type: "assistant", session_id: SESSION_ID, message: { role: "assistant", content } });
  let result: string;
  try {
    result = await tools.call("request_input", input);
  } catch (error) {
    say(`My question could not be filed: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  append("user", [{ type: "tool_result", tool_use_id: toolId, content: result }]);
  // A receipt means the answer arrives later as a message; anything else carries it now.
  say(/\bnot answered\b/iu.test(result) ? "I asked you a question. Answer it by voice when you're ready." : answeredReply(result));
}

async function play(prompt: string): Promise<void> {
  if (!identity) {
    identity = practiceIdentity(prompt) ?? { role: "agent", name: "Echo" };
    say(greeting(identity));
    finishTurn();
    // The agent that is not running says hello and waits: the daemon stops it once its launch is
    // recorded (`stopWhenGreeted` in routes.ts). Leaving on its own could beat the dispatcher's
    // bookkeeping, and a launch that ends before it is recorded is a failed launch, not a stop.
    return;
  }
  const turn = readPracticeTurn(prompt);
  if (turn.answer) say(answeredReply(turn.words));
  else if (asksForQuestion(turn.words)) await ask();
  else {
    const reply = replyTo(turn.words);
    await answer(turn.requestId, reply.written, reply.takeaway);
  }
  finishTurn();
}

const pendingPrompts: string[] = [];
async function drain(): Promise<void> {
  if (turnOpen) return;
  const next = pendingPrompts.shift();
  if (next === undefined) return;
  turnOpen = true;
  try {
    await play(next);
  } finally {
    turnOpen = false;
    void drain();
  }
}

function promptText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  return raw.filter((block): block is { type: "text"; text: string } =>
    typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text").map(block => block.text).join("\n");
}

emit({ type: "system", subtype: "init", session_id: SESSION_ID, model: MODEL });
// A resumed session already greeted; it waits quietly for the next message.
if (RESUMED) {
  identity = { role: "agent", name: "" };
  setTimeout(() => { if (!turnOpen) emit({ type: "result", subtype: "success", session_id: SESSION_ID }); }, 750);
}

const input = createInterface({ input: process.stdin });
input.on("line", line => {
  if (!line.trim()) return;
  let frame: { type?: string; request_id?: string; request?: { subtype?: string }; message?: { content?: unknown } };
  try { frame = JSON.parse(line) as typeof frame; } catch { return; }
  if (frame.type === "control_request") {
    const response = frame.request?.subtype === "get_usage" ? { rate_limits_available: false } : {};
    emit({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response } });
    return;
  }
  if (frame.type !== "user") return;
  const prompt = promptText(frame.message?.content);
  append("user", prompt);
  pendingPrompts.push(prompt);
  void drain();
});
input.on("close", () => {
  mcp?.child.stdin.end();
  process.exit(0);
});
