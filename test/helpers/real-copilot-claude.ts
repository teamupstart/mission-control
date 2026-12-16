import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { deferred } from "./deferred.ts";
import { managedClaudeDropsStdioServer } from "./managed-agent-policy.ts";
import { tempDir } from "../temp-root.mjs";

// Copilot on the real bundled Claude Code, launched by the SDK supervisor for a seeded Copilot run
// on all native sources, with a large connector in the operator's native configuration and a
// scripted local Messages endpoint in place of the model. No tokens are spent.

export type Block = { type: string; id?: string; name?: string; text?: string; tool_use_id?: string; content?: unknown; is_error?: boolean };
export type Tool = { name?: string; input_schema?: unknown; defer_loading?: boolean };
export type ToolUse = { id: string; name: string; input: object };

/** What the scripted model sees of one request: the last user message and the tools offered. */
export interface ModelTurn {
  /** The tool result the last user message carries, if any. */
  result: Block | undefined;
  /** The text of the last user message. */
  text: string;
  tools: Tool[];
}

export interface RealCopilot {
  runId: string;
  loopPrompt: string;
  /** Every Messages request Claude Code sent, in order. */
  requests: Array<{ bytes: number; tools: Tool[]; system: string }>;
  /** Every tool result Claude Code sent back, by tool use id. */
  results: Map<string, Block>;
  /** The connector's tools/call requests, in order. */
  connectorCalls(): Array<{ name: string; arguments: Record<string, unknown> }>;
  /** Sends a turn and waits for it to end, failing on a driver failure. */
  sendTurn(text: string): Promise<void>;
  /** The session as the registry holds it now. */
  session(): import("../../src/shared/types.ts").Session | undefined;
}

export const CONNECTOR_SERVER = "fixture";

/**
 * Why this machine cannot run these tests, or null. Every server they hand Claude Code is a stdio
 * server, and a managed `allowedMcpServers` list of remote URLs drops them all, Mission Control's
 * own included, which managed policy applies ahead of the test's private CLAUDE_CONFIG_DIR. Machine
 * policy, not product behaviour: CI runs these on Linux, where no managed policy applies.
 */
export function realClaudeStdioSkip(): string | null {
  return managedClaudeDropsStdioServer("mission-control", [process.execPath]);
}

export const readJsonLines = <T>(path: string): T[] => existsSync(path)
  ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as T)
  : [];

export async function startRealCopilot(t: TestContext, options: {
  taskId: string;
  connectorTools: number;
  /**
   * Set `alwaysLoad: true` on the connector in the operator's configuration, so Claude Code sends
   * its every definition on every request whatever tool search does: the request that overflowed.
   */
  alwaysLoad?: boolean;
  /** The resident profile the run belongs to: Copilot's unless named. */
  profileId?: string;
  /** The connector tool the operator's own Claude Code permissions allow. */
  allowedConnectorTool: string;
  /** Mission Control's server for the launch: command arguments run with this Node. */
  missionArgs(root: string): string[];
  /** The scripted model: the tool it calls next, or null to end its turn. */
  respond(turn: ModelTurn): ToolUse | null;
}): Promise<RealCopilot> {
  const root = realpathSync(tempDir(`${options.taskId}-`));
  const cwd = join(root, "resident");
  const config = join(root, ".claude");
  mkdirSync(cwd);
  mkdirSync(config);
  process.env.MISSION_HOME = join(root, "state");
  const calls = join(root, "connector-calls.jsonl");
  // The operator's native configuration supplies the connector and its permission, as for an
  // install with many claude.ai and plugin connectors.
  writeFileSync(join(config, ".claude.json"), JSON.stringify({
    mcpServers: {
      [CONNECTOR_SERVER]: {
        type: "stdio", command: process.execPath, args: [resolve("test/fixtures/many-tools-mcp.mjs"), String(options.connectorTools), calls], env: {},
        ...(options.alwaysLoad ? { alwaysLoad: true } : {}),
      },
    },
  }));
  writeFileSync(join(config, "settings.json"), JSON.stringify({ permissions: { allow: [options.allowedConnectorTool] } }));

  const { Registry } = await import("../../src/server/registry.ts");
  const { closeDb } = await import("../../src/server/db.ts");
  const { SdkSupervisor } = await import("../../src/server/sdk/supervisor.ts");
  const { HARNESSES } = await import("../../src/server/harness/index.ts");
  const { claudeSdkSpec } = await import("../../src/server/harness/claude/sdk.ts");
  const { defaultClaudeSdkDeps } = await import("../../src/server/harness/claude/sdk-deps.ts");
  const { residentRunForTask } = await import("../../src/server/residents/store.ts");
  const { writeRunMcpSnapshot } = await import("../../src/server/residents/mcp-store.ts");
  const { residentMcpLaunchForRun } = await import("../../src/server/residents/mcp-launch.ts");
  const { seedResidentRun } = await import("./system-resident-run.ts");
  const { mkTask } = await import("./session-fixture.ts");
  const runId = options.profileId ? seedResidentRun(options.taskId, options.profileId) : seedResidentRun(options.taskId);
  const { settings } = residentRunForTask(options.taskId)!.run;
  assert.equal(settings.mcp.nativeSources, "all");
  writeRunMcpSnapshot(runId, [], Date.now());

  const requests: RealCopilot["requests"] = [];
  const results = new Map<string, Block>();
  const provider = createServer(async (req, res) => {
    if (!req.url?.startsWith("/v1/messages?") && req.url !== "/v1/messages") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as { model: string; messages: Array<{ role: string; content: string | Block[] }>; tools?: Tool[]; system?: unknown };
    const tools = parsed.tools ?? [];
    requests.push({ bytes: Buffer.byteLength(body), tools, system: JSON.stringify(parsed.system ?? "") });
    const last = [...parsed.messages].reverse().find(message => message.role === "user");
    const blocks = typeof last?.content === "string" ? [{ type: "text", text: last.content }] : last?.content ?? [];
    const result = blocks.find(block => block.type === "tool_result");
    if (result?.tool_use_id) results.set(result.tool_use_id, result);
    const next = options.respond({ result, text: blocks.map(block => block.text ?? "").join("\n"), tools });
    const block = next ? { type: "tool_use", id: next.id, name: next.name, input: {} } : { type: "text", text: "" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", { message: { id: `msg_${requests.length}`, type: "message", role: "assistant",
      model: parsed.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
    send("content_block_start", { index: 0, content_block: block });
    send("content_block_delta", { index: 0, delta: next ? { type: "input_json_delta", partial_json: JSON.stringify(next.input) } : { type: "text_delta", text: "Done." } });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: next ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    send("message_stop", {});
    res.end();
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const { port } = provider.address() as AddressInfo;
  const original = HARNESSES.claude.sdk;
  // No ENABLE_TOOL_SEARCH: Claude Code decides as it does on the operator's machine.
  HARNESSES.claude.sdk = claudeSdkSpec({
    executable: async () => fileURLToPath(import.meta.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`)),
    query: defaultClaudeSdkDeps.query,
    env: () => ({
      PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: config, TMPDIR: process.env.TMPDIR,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: "fixture",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    }),
  });
  const registry = new Registry();
  const supervisor = new SdkSupervisor(registry);
  t.after(async () => {
    await supervisor.stopAll();
    HARNESSES.claude.sdk = original;
    provider.closeAllConnections();
    provider.close();
    closeDb();
  });
  const { agent, model, effort } = settings.execution;
  const session = await supervisor.start({
    agent, model, effort, name: "Copilot", cwd, prompt: "", taskId: options.taskId, permissionMode: null,
    residentMcp: residentMcpLaunchForRun(runId, settings.mcp.nativeSources),
    mcp: { serverName: "mission-control", command: process.execPath, args: options.missionArgs(root), env: {} },
  });
  registry.upsertTask(mkTask({ id: options.taskId, sessionId: session.id, agent, kind: "resident", status: "running", worktreePath: cwd }));
  const sendTurn = async (text: string) => {
    const done = deferred();
    let failure: string | undefined;
    const off = registry.onDriverTurnDone(event => {
      if (event.sessionId !== session.id) return;
      failure = event.failure?.message;
      done.resolve();
    });
    try {
      await supervisor.send(session.id, { text });
      await done.promise;
      assert.equal(failure, undefined);
    } finally {
      off();
    }
  };
  return {
    runId, loopPrompt: settings.loop.prompt, requests, results, sendTurn,
    connectorCalls: () => readJsonLines(calls),
    session: () => registry.getSession(session.id),
  };
}
