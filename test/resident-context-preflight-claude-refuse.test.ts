import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { CONNECTOR_SERVER, realClaudeStdioSkip, startRealCopilot } from "./helpers/real-copilot-claude.ts";

// The start preflight on the real bundled Claude Code for an ordinary resident
// (docs/residents.md#when-a-launch-would-not-fit): the same 1,500-tool connector marked
// `alwaysLoad: true` as `resident-context-preflight-claude.test.ts`, which a resident other than
// Copilot is refused for rather than started without. Its own file, because `startRealCopilot`
// gives each test a fresh state home and a test process can open only one. No tokens are spent.

const CONNECTOR_TOOLS = 1500;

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
