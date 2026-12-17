import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import { CONNECTOR_SERVER, readJsonLines, realClaudeStdioSkip, startRealCopilot, type Block } from "./helpers/real-copilot-claude.ts";

// The first-use connector grant (docs/copilot.md#connectors, personas/copilot.md "Ask once before
// using a connector") for a connector Copilot finds through tool search. The scripted model plays
// the Persona's rule, and each of its choices follows what Mission Control's tools answer: it reads
// `connectorGrants`, asks through `request_input` only when the connector is not there, records the
// grant with `copilot_record_learning`, and on a later turn reads the grant back and does not ask.

const grantedIn = (result: Block | undefined) => /connector[\\"]*:[\\"]*fixture/.test(JSON.stringify(result?.content ?? ""));

test("Copilot asks once before a connector that tool search found, records the grant, and does not ask again", { timeout: 90_000, skip: realClaudeStdioSkip() ?? false }, async t => {
  const connectorTool = `mcp__${CONNECTOR_SERVER}__fixture_tool_0007`;
  const mission = (tool: string) => `mcp__mission-control__${tool}`;
  const first = "Use the fixture connector to read resource 7.";
  const second = "Read resource 7 again.";
  let missionDir = "";
  let turn = 0;
  const copilot = await startRealCopilot(t, {
    taskId: "copilot-connector-grant",
    connectorTools: 1500,
    allowedConnectorTool: connectorTool,
    missionArgs: (root) => {
      missionDir = root;
      return [resolve("test/fixtures/copilot-grant-mission-mcp.mjs"), join(root, "grants.json"), join(root, "mission-calls.jsonl")];
    },
    respond: ({ result, text }) => {
      const id = result?.tool_use_id;
      // A turn starts by finding the connector (on its first use) and reading the learner record.
      if (!result && text.includes(first)) return { id: "t1_search", name: "ToolSearch", input: { query: `select:${connectorTool}`, max_results: 1 } };
      if (!result && text.includes(second)) return { id: `t${turn}_learner`, name: mission("copilot_get_learner"), input: {} };
      if (id === "t1_search") return { id: "t1_learner", name: mission("copilot_get_learner"), input: {} };
      // The record decides: granted, call it; not granted, ask once, record the answer, then call.
      if (id === `t${turn}_learner`) {
        return grantedIn(result)
          ? { id: `t${turn}_call`, name: connectorTool, input: { service: "checkout" } }
          : { id: `t${turn}_ask`, name: mission("request_input"), input: { question: "May I use the fixture connector to read resource 7?" } };
      }
      if (id === `t${turn}_ask`) return { id: `t${turn}_record`, name: mission("copilot_record_learning"), input: { kind: "connectorGrant", connector: CONNECTOR_SERVER, scope: "read records" } };
      if (id === `t${turn}_record`) return { id: `t${turn}_call`, name: connectorTool, input: { service: "checkout" } };
      return null;
    },
  });
  const missionCalls = () => readJsonLines<{ name: string; arguments: Record<string, unknown> }>(join(missionDir, "mission-calls.jsonl"));
  const { humanResidentTurn } = await import("../src/server/residents/loop-store.ts");

  // Before any tool search, the grant's own tools are in the prompt with their definitions, while
  // the connector's are not: Copilot can check and ask before it has loaded the connector at all.
  humanResidentTurn(copilot.runId);
  turn = 1;
  await copilot.sendTurn(first);
  const opening = copilot.requests[0]!.tools;
  for (const tool of ["copilot_get_learner", "request_input", "copilot_record_learning"]) {
    assert.ok(opening.some(entry => entry.name === mission(tool) && entry.input_schema && !entry.defer_loading), `${tool} is loaded before tool search`);
  }
  assert.equal(opening.some(entry => entry.name?.startsWith(`mcp__${CONNECTOR_SERVER}__`) && entry.input_schema && !entry.defer_loading), false);
  // The first use: found through tool search, not yet granted, so asked once and recorded, then called.
  for (const id of ["t1_search", "t1_learner", "t1_ask", "t1_record", "t1_call"]) {
    assert.equal(copilot.results.get(id)?.is_error, undefined, `${id}: ${JSON.stringify(copilot.results.get(id))}`);
  }
  assert.deepEqual(missionCalls().map(call => call.name), ["copilot_get_learner", "request_input", "copilot_record_learning"]);
  assert.deepEqual(missionCalls()[2]!.arguments, { kind: "connectorGrant", connector: CONNECTOR_SERVER, scope: "read records" });
  assert.deepEqual(copilot.connectorCalls().map(call => call.name), ["fixture_tool_0007"]);

  // A later turn reads the recorded grant back and calls the connector without asking again.
  humanResidentTurn(copilot.runId);
  turn = 2;
  await copilot.sendTurn(second);
  assert.ok(grantedIn(copilot.results.get("t2_learner")), JSON.stringify(copilot.results.get("t2_learner")));
  assert.equal(copilot.results.get("t2_ask"), undefined, "Copilot did not ask again");
  assert.equal(copilot.results.get("t2_call")?.is_error, undefined, JSON.stringify(copilot.results.get("t2_call")));
  assert.equal(missionCalls().filter(call => call.name === "request_input").length, 1);
  assert.deepEqual(copilot.connectorCalls().map(call => call.name), ["fixture_tool_0007", "fixture_tool_0007"]);
  t.diagnostic(`Real Claude Code, local model fixture. Mission calls: ${missionCalls().map(call => call.name).join(", ")}. Connector calls: ${copilot.connectorCalls().length}.`);
});
