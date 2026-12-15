import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startGuidanceHttp } from "./fixtures/fake-guidance-mcp.mjs";
import { deferred } from "./helpers/deferred.ts";
import { managedClaudeDropsStdioServer } from "./helpers/managed-agent-policy.ts";
import { tempDir } from "./temp-root.mjs";

// The stdio server this test hands Claude Code as "mission-control", as its command and arguments.
const MISSION_SERVER = [process.execPath, resolve("test/fixtures/fake-guidance-mcp.mjs")];

test("Copilot's installed Claude Code hook stops a native MCP call before execution on a daily wake", {
  timeout: 45_000,
  // Machine policy, not product behaviour: CI runs this on Linux, where no managed policy applies.
  skip: managedClaudeDropsStdioServer("mission-control", MISSION_SERVER) ?? false,
}, async t => {
  const root = realpathSync(tempDir("copilot-claude-"));
  const cwd = join(root, "resident");
  const config = join(root, ".claude");
  mkdirSync(cwd);
  mkdirSync(config);
  process.env.MISSION_HOME = join(root, "state");
  const connector = await startGuidanceHttp();
  t.after(() => connector.close());
  const tool = "mcp__fixture__get_guidance";
  const input = { task: "Read fixture guidance", repo: { name: "sample" } };
  // Only the native user configuration supplies the connector and its permission.
  writeFileSync(join(config, ".claude.json"), JSON.stringify({
    mcpServers: { fixture: { type: "http", url: connector.url } },
  }));
  writeFileSync(join(config, "settings.json"), JSON.stringify({ permissions: { allow: [tool] } }));

  const { Registry } = await import("../src/server/registry.ts");
  const { closeDb } = await import("../src/server/db.ts");
  const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
  const { HARNESSES } = await import("../src/server/harness/index.ts");
  const { claudeSdkSpec } = await import("../src/server/harness/claude/sdk.ts");
  const { defaultClaudeSdkDeps } = await import("../src/server/harness/claude/sdk-deps.ts");
  const { humanResidentTurn, claimResidentWake } = await import("../src/server/residents/loop-store.ts");
  const { residentRunForTask } = await import("../src/server/residents/store.ts");
  const { writeRunMcpSnapshot } = await import("../src/server/residents/mcp-store.ts");
  const { residentMcpLaunchForRun } = await import("../src/server/residents/mcp-launch.ts");
  const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const taskId = "copilot-claude";
  const runId = seedResidentRun(taskId);
  const { settings } = residentRunForTask(taskId)!.run;
  assert.equal(settings.mcp.nativeSources, "all");
  writeRunMcpSnapshot(runId, [], Date.now());

  // Script only the model. Claude Code discovers the server, runs PreToolUse,
  // and sends the tool result (or the hook refusal) back to the Messages endpoint.
  const answers: Array<{ tool_use_id: string; content: string; is_error?: boolean }> = [];
  let attempts = 0;
  const provider = createServer(async (req, res) => {
    if (!req.url?.startsWith("/v1/messages?") && req.url !== "/v1/messages") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { model, messages, tools = [] } = JSON.parse(body);
    const last = messages.at(-1).content;
    const result = Array.isArray(last) && last.find(block => block.type === "tool_result");
    if (result) answers.push(result);
    const prompt = attempts === 0 ? input.task : settings.loop.prompt;
    const hasPrompt = messages.some(({ content }: { content: string | { text?: string }[] }) =>
      typeof content === "string" ? content.includes(prompt) : content.some(block => block.text?.includes(prompt)));
    const call = !result && attempts < 2 && hasPrompt
      && tools.some((entry: { name: string }) => entry.name === tool);
    const block = call ? { type: "tool_use", id: "toolu_" + ++attempts, name: tool, input: {} } : { type: "text", text: "" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send("message_start", { message: { id: "msg_" + (attempts + answers.length), type: "message", role: "assistant",
      model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
    send("content_block_start", { index: 0, content_block: block });
    send("content_block_delta", { index: 0, delta: call ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text: "Done." } });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    send("message_stop", {});
    res.end();
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const { port } = provider.address() as AddressInfo;
  const original = HARNESSES.claude.sdk;
  HARNESSES.claude.sdk = claudeSdkSpec({
    executable: async () => fileURLToPath(import.meta.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`)),
    query: defaultClaudeSdkDeps.query,
    env: () => ({
      PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: config, TMPDIR: process.env.TMPDIR,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: "fixture",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false",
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
    agent, model, effort, name: "Copilot", cwd, prompt: "", taskId, permissionMode: null,
    residentMcp: residentMcpLaunchForRun(runId, settings.mcp.nativeSources),
    mcp: { serverName: "mission-control", command: MISSION_SERVER[0]!, args: MISSION_SERVER.slice(1), env: {} },
  });
  registry.upsertTask(mkTask({ id: taskId, sessionId: session.id, agent, kind: "resident", status: "running", worktreePath: cwd }));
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
  humanResidentTurn(runId);
  await sendTurn(input.task);
  assert.deepEqual(connector.calls, [{ name: "get_guidance", arguments: input }]);
  assert.equal(answers[0]?.tool_use_id, "toolu_1");
  assert.match(answers[0].content, /guidance for sample/);
  assert.ok(claimResidentWake(runId, "loop", null, Date.now()));
  await sendTurn(settings.loop.prompt);
  assert.equal(attempts, 2);
  assert.equal(answers[1]?.tool_use_id, "toolu_2");
  assert.equal(answers[1].is_error, true);
  assert.match(answers[1].content, /PreToolUse.*Copilot may not call mcp__fixture__get_guidance on a wake turn/);
  assert.equal(connector.calls.length, 1);
  t.diagnostic(`Real Claude Code, local model fixture. Operator turn received guidance. Daily wake received "${answers[1].content}". Native tools/call requests across both turns: ${connector.calls.length}.`);
});
