import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { CONNECTOR_SERVER, realClaudeStdioSkip, startRealCopilot } from "./helpers/real-copilot-claude.ts";

/** About the size of an operator's native connector set: 1,500 tools of roughly 900 tokens each. */
const CONNECTOR_TOOLS = 1500;
/**
 * The largest request this test lets Copilot send. Every connector definition sent eagerly comes
 * to about 6 MB here; with tool search Copilot's requests carry names only and stay near 60 KB.
 */
const MAX_REQUEST_BYTES = 400_000;

test("Copilot keeps tool search on Claude Code, so a large connector set loads on demand and stays behind its wake rule", { timeout: 90_000, skip: realClaudeStdioSkip() ?? false }, async t => {
  const connectorTool = `mcp__${CONNECTOR_SERVER}__fixture_tool_0007`;
  const human = "What does fixture resource 7 hold?";
  let loopPrompt = "";
  const copilot = await startRealCopilot(t, {
    taskId: "copilot-tool-search",
    connectorTools: CONNECTOR_TOOLS,
    allowedConnectorTool: connectorTool,
    missionArgs: () => [resolve("test/fixtures/fake-guidance-mcp.mjs")],
    // A person's turn: find the connector through tool search, then call it. A wake: try the
    // connector it already found, then tool search; both are refused before they run.
    respond: ({ result, text }) =>
      !result && text.includes(human) ? { id: "toolu_search", name: "ToolSearch", input: { query: `select:${connectorTool}`, max_results: 1 } }
        : result?.tool_use_id === "toolu_search" ? { id: "toolu_call", name: connectorTool, input: { service: "checkout" } }
          : !result && loopPrompt && text.includes(loopPrompt) ? { id: "toolu_wake_call", name: connectorTool, input: { service: "checkout" } }
            : result?.tool_use_id === "toolu_wake_call" ? { id: "toolu_wake_search", name: "ToolSearch", input: { query: "fixture resource", max_results: 5 } }
              : null,
  });
  loopPrompt = copilot.loopPrompt;
  const { requests, results } = copilot;
  const { humanResidentTurn, claimResidentWake } = await import("../src/server/residents/loop-store.ts");

  humanResidentTurn(copilot.runId);
  await copilot.sendTurn(human);
  // The first request already carries every connector definition when tool search is gone.
  const firstTurnLargest = Math.max(...requests.map(request => request.bytes));
  assert.ok(firstTurnLargest < MAX_REQUEST_BYTES, `the person's turn sent a ${firstTurnLargest}-byte request`);
  // Tool search found the connector and the person's turn called it.
  assert.equal(results.get("toolu_search")?.is_error, undefined, JSON.stringify(results.get("toolu_search")));
  assert.equal(results.get("toolu_call")?.is_error, undefined, JSON.stringify(results.get("toolu_call")));
  assert.deepEqual(copilot.connectorCalls().map(call => call.name), ["fixture_tool_0007"]);

  // A wake still never reaches a connector, whether it was found by tool search or not, and
  // cannot search for one either.
  assert.ok(claimResidentWake(copilot.runId, "loop", null, Date.now()));
  await copilot.sendTurn(loopPrompt);
  assert.equal(results.get("toolu_wake_call")?.is_error, true);
  assert.match(JSON.stringify(results.get("toolu_wake_call")?.content), /Copilot may not call mcp__fixture__fixture_tool_0007 on a wake turn/);
  assert.equal(results.get("toolu_wake_search")?.is_error, true);
  assert.match(JSON.stringify(results.get("toolu_wake_search")?.content), /Copilot may not call ToolSearch on a wake turn/);
  assert.equal(copilot.connectorCalls().length, 1);

  // Every request stayed small: the connector set was never sent whole, only the tool the person's
  // turn loaded. Copilot's built-ins are tool search alone, and its own Mission tools stay loaded.
  assert.ok(requests.length >= 4, `requests: ${requests.length}`);
  const largest = Math.max(...requests.map(request => request.bytes));
  assert.ok(largest < MAX_REQUEST_BYTES, `largest request was ${largest} bytes`);
  for (const { tools } of requests) {
    const connectorSchemas = tools.filter(tool => tool.name?.startsWith(`mcp__${CONNECTOR_SERVER}__`) && tool.input_schema && !tool.defer_loading);
    assert.ok(connectorSchemas.every(tool => tool.name === connectorTool), JSON.stringify(connectorSchemas.map(tool => tool.name)));
    const builtins = tools.filter(tool => tool.name && !tool.name.startsWith("mcp__")).map(tool => tool.name);
    assert.deepEqual(builtins.filter(name => name !== "DeferredToolPlaceholder"), ["ToolSearch"]);
    assert.ok(tools.some(tool => tool.name === "mcp__mission-control__get_guidance" && tool.input_schema && !tool.defer_loading),
      "Copilot's own Mission tools stay in the prompt");
  }
  t.diagnostic(`Real Claude Code, local model fixture, ${CONNECTOR_TOOLS} connector tools. Requests: ${requests.length}; largest ${largest} bytes. Wake refusals: "${JSON.stringify(results.get("toolu_wake_call")?.content)}" and "${JSON.stringify(results.get("toolu_wake_search")?.content)}".`);
});
