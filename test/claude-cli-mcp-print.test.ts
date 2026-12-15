import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./temp-root.mjs";

// A headless `print` call that selects MCP tools, on the real bundled Claude Code, with a
// 1,500-tool connector in the native user configuration and a scripted local Messages endpoint.
// The connector must stay reachable, its definitions must stay deferred behind tool search, and
// the caller's pre-approvals must be the ones that decide what runs. No tokens are spent.

const CONNECTOR_TOOLS = 1500;
/** Every connector definition sent eagerly comes to about 6 MB; deferred, a request is near 60 KB. */
const MAX_REQUEST_BYTES = 400_000;
const CONNECTOR_TOOL = "mcp__fixture__fixture_tool_0007";

const root = realpathSync(tempDir("claude-mcp-print-"));
const config = join(root, ".claude");
mkdirSync(config);
const calls = join(root, "connector-calls.jsonl");
writeFileSync(join(config, ".claude.json"), JSON.stringify({
  mcpServers: { fixture: { type: "stdio", command: process.execPath, args: [resolve("test/fixtures/many-tools-mcp.mjs"), String(CONNECTOR_TOOLS), calls], env: {} } },
}));

type Tool = { name?: string; input_schema?: unknown; defer_loading?: boolean };
type Block = { type: string; tool_use_id?: string; content?: unknown; is_error?: boolean };
type ToolUse = { id: string; name: string; input: object };
const requests: Array<{ bytes: number; tools: Tool[] }> = [];
const results: Block[] = [];
/** What the scripted model calls next, given the tool results so far; null ends its turn. */
let script: (answered: Block[]) => ToolUse | null = () => null;

const provider = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
    res.writeHead(req.url?.includes("count_tokens") ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 1 }));
    return;
  }
  const { model, messages, tools = [] } = JSON.parse(body) as { model: string; messages: Array<{ role: string; content: string | Block[] }>; tools?: Tool[] };
  requests.push({ bytes: Buffer.byteLength(body), tools });
  const answered = messages.flatMap(message => typeof message.content === "string" ? [] : message.content.filter(block => block.type === "tool_result"));
  results.splice(0, results.length, ...answered);
  const next = script(answered);
  const block = next ? { type: "tool_use", id: next.id, name: next.name, input: {} } : { type: "text", text: "" };
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", { message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  send("content_block_start", { index: 0, content_block: block });
  send("content_block_delta", { index: 0, delta: next ? { type: "input_json_delta", partial_json: JSON.stringify(next.input) } : { type: "text_delta", text: "Done." } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: next ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
  send("message_stop", {});
  res.end();
});
provider.listen(0, "127.0.0.1");
await once(provider, "listening");
Object.assign(process.env, {
  HOME: root,
  CLAUDE_CONFIG_DIR: config,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  ANTHROPIC_API_KEY: "fixture",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  MISSION_CLAUDE_BIN: fileURLToPath(import.meta.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`)),
});
delete process.env.ENABLE_TOOL_SEARCH;
// Below the overrides: the runner reads the binary and environment when it is first used.
const { runClaudeText } = await import("../src/server/claude-cli.ts");

const connectorCalls = () => existsSync(calls)
  ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(line => (JSON.parse(line) as { name: string }).name)
  : [];

test.after(() => {
  provider.closeAllConnections();
  provider.close();
});

/** The first request stayed small, declared no connector definition and kept tool search. */
function assertDeferred(t: { diagnostic(message: string): void }) {
  assert.ok(requests.length >= 2, `requests: ${requests.length}`);
  const first = requests[0]!;
  assert.ok(first.bytes < MAX_REQUEST_BYTES, `the first request was ${first.bytes} bytes`);
  const eager = first.tools.filter(tool => tool.name?.startsWith("mcp__fixture__") && tool.input_schema && !tool.defer_loading);
  assert.deepEqual(eager.map(tool => tool.name), [], "no connector definition is sent before it is needed");
  assert.ok(first.tools.some(tool => tool.name === "ToolSearch"), "tool search is kept");
  t.diagnostic(`first request ${first.bytes} bytes; built-ins ${JSON.stringify(first.tools.filter(tool => !tool.name?.startsWith("mcp__")).map(tool => tool.name))}`);
}

for (const [label, opts] of [
  ["named only in the pre-approvals", { allowedTools: CONNECTOR_TOOL }],
  ["named in the tool list without ToolSearch", { tools: CONNECTOR_TOOL, allowedTools: CONNECTOR_TOOL }],
] as const) {
  test(`a print call with its connector ${label} reaches it, with the connector's definitions deferred`, { timeout: 90_000 }, async t => {
    requests.length = 0;
    script = answered => answered.length === 0 ? { id: "toolu_call", name: CONNECTOR_TOOL, input: { service: "checkout" } } : null;
    const before = connectorCalls().length;
    await runClaudeText("Read fixture resource 7.", { timeoutMs: 60_000, ...opts });
    // The call ran: the caller's pre-approval let it through in print mode, where nothing can ask.
    assert.deepEqual(connectorCalls().slice(before), ["fixture_tool_0007"]);
    assertDeferred(t);
  });
}

test("a print call that selects tool search alone can find a connector tool, still deferred and not pre-approved", { timeout: 90_000 }, async t => {
  requests.length = 0;
  // Find the tool, then try to call it: discovery must not authorize the call.
  script = answered => answered.length === 0
    ? { id: "toolu_search", name: "ToolSearch", input: { query: `select:${CONNECTOR_TOOL}`, max_results: 1 } }
    : answered.length === 1 ? { id: "toolu_unapproved", name: CONNECTOR_TOOL, input: { service: "checkout" } }
      : null;
  const before = connectorCalls().length;
  await runClaudeText("Find the tool that reads fixture resource 7.", { timeoutMs: 60_000, tools: "ToolSearch", allowedTools: "ToolSearch" });
  // The native server loaded, so tool search found the tool rather than an empty catalog.
  const search = results.find(block => block.tool_use_id === "toolu_search");
  assert.ok(search, "tool search answered");
  assert.equal(search.is_error, undefined, JSON.stringify(search));
  assert.match(JSON.stringify(search.content), /fixture_tool_0007/);
  // Finding a tool is not permission to call it: the attempt is refused and never reaches the server.
  const attempt = results.find(block => block.tool_use_id === "toolu_unapproved");
  assert.ok(attempt, "the connector call was answered");
  assert.equal(attempt.is_error, true, JSON.stringify(attempt));
  assert.deepEqual(connectorCalls().slice(before), []);
  assertDeferred(t);
});
