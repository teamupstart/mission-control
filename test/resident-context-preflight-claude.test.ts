import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { CONNECTOR_SERVER, realClaudeStdioSkip, startRealCopilot } from "./helpers/real-copilot-claude.ts";

// The start preflight on the real bundled Claude Code (docs/residents.md#when-a-launch-would-not-fit),
// launched by the SDK supervisor for a seeded resident run on all native sources, with a scripted
// local Messages endpoint in place of the model. The operator's native configuration holds a
// 1,500-tool connector marked `alwaysLoad: true`, so Claude Code would send every one of its
// definitions on every request whatever tool search does: about 1.65 million tokens by its own
// count, the request that made Copilot answer "Prompt is too long" on every turn. No tokens are spent.

const CONNECTOR_TOOLS = 1500;
/** The largest request a Mission-only start may send: the connector's definitions alone are about 6 MB. */
const MAX_REQUEST_BYTES = 400_000;

test("a system resident whose connectors would not fit starts with Mission Control's tools only, and says which connector and what to change", {
  timeout: 120_000,
  skip: realClaudeStdioSkip() ?? false,
}, async t => {
  const human = "What can you do?";
  const copilot = await startRealCopilot(t, {
    taskId: "copilot-context-preflight",
    connectorTools: CONNECTOR_TOOLS,
    alwaysLoad: true,
    allowedConnectorTool: `mcp__${CONNECTOR_SERVER}__fixture_tool_0007`,
    missionArgs: () => [resolve("test/fixtures/fake-guidance-mcp.mjs")],
    respond: () => null,
  });
  // The driver reports the notice during its start, and the registry applies it from the event
  // pump once the session is registered, so it is waited for rather than read once.
  const deadline = Date.now() + 10_000;
  while (!copilot.session()?.contextNotice && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  const notice = copilot.session()?.contextNotice;
  assert.equal(notice?.kind, "connectors_dropped", JSON.stringify(notice));
  assert.equal(copilot.requests.length, 0, "nothing was sent to the model before the preflight decided");
  assert.match(notice.message, /^Copilot started with Mission Control's tools only: its connectors would not fit in the context window \(about [\d,]+ tokens against .*'s limit of [\d,]+\)\./);
  assert.match(notice.message, /fixture is the largest/);
  assert.match(notice.message, /Under Residents → Copilot → MCP servers, choose Pinned at launch .* then restart Copilot\./);

  const { humanResidentTurn } = await import("../src/server/residents/loop-store.ts");
  humanResidentTurn(copilot.runId);
  await copilot.sendTurn(human);
  assert.ok(copilot.requests.length >= 1);
  for (const { bytes, tools } of copilot.requests) {
    assert.ok(bytes < MAX_REQUEST_BYTES, `a ${bytes}-byte request`);
    assert.ok(!tools.some(tool => tool.name?.startsWith(`mcp__${CONNECTOR_SERVER}__`)), "no connector tool is offered at all");
    assert.ok(tools.some(tool => tool.name === "mcp__mission-control__get_guidance"), "Mission Control's own tools are");
  }
  // The notice lasts as long as the start that dropped the connectors.
  assert.equal(copilot.session()?.contextNotice?.kind, "connectors_dropped");
  t.diagnostic(`Notice: ${notice.message}`);
});

test("an ordinary resident whose request would not fit stays stopped with the same facts, and is never started without its connectors", {
  timeout: 120_000,
  skip: realClaudeStdioSkip() ?? false,
}, async t => {
  const { builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");
  let reason = "";
  await assert.rejects(startRealCopilot(t, {
    taskId: "sidekick-context-preflight",
    profileId: builtinResidentProfileId("sidekick"),
    connectorTools: CONNECTOR_TOOLS,
    alwaysLoad: true,
    allowedConnectorTool: `mcp__${CONNECTOR_SERVER}__fixture_tool_0007`,
    missionArgs: () => [resolve("test/fixtures/fake-guidance-mcp.mjs")],
    respond: () => null,
  }), (error: Error) => {
    reason = error.message;
    return true;
  });
  assert.match(reason, /^Sidekick did not start: its first request would not fit in the context window \(about [\d,]+ tokens against .*'s limit of [\d,]+\)\./);
  assert.match(reason, /fixture is the largest/);
  assert.match(reason, /Under the Sidekick profile's MCP servers card, choose Pinned at launch .* then launch it again\.$/);
  t.diagnostic(`Refusal: ${reason}`);
});
