import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tempDir } from "./temp-root.mjs";

// The MCP child's half of Copilot's read-only boundary. A server the daemon restricted to Copilot's
// calls (`MISSION_MCP_ALLOWED_CALLS`) offers only those tools, refuses any other call, and sends
// no request at all until the session's credential is readable, so a call can never reach the
// daemon as an anonymous machine-token request that its gate does not narrow.
//
// Drives the real MCP server over stdio against a stub daemon that records every request.

const { COPILOT_MISSION_MCP_TOOLS } = await import("../src/server/mission-mcp.ts");
const { MISSION_MCP_ALLOWED_CALLS_ENV, MISSION_MCP_CALLER_HEADER, MISSION_MCP_TOOL_HEADER } =
  await import("../src/shared/mission-mcp-calls.ts");

const home = tempDir("copilot-mcp-restricted-");
// The child's own temp directory, where it looks for its credential (`sessionScoutCredentialPath`).
const childTmp = tempDir("copilot-mcp-restricted-tmp-");
const locator = randomBytes(32).toString("hex");
const requests: { url: string; tool: string | undefined; caller: string | undefined }[] = [];
const daemon = createServer((req: IncomingMessage, res) => {
  req.resume();
  req.on("end", () => {
    requests.push({
      url: req.url ?? "",
      tool: req.headers[MISSION_MCP_TOOL_HEADER] as string | undefined,
      caller: req.headers[MISSION_MCP_CALLER_HEADER] as string | undefined,
    });
    res.writeHead(200, { "content-type": "application/json" }).end("[]");
  });
});
const client = new Client({ name: "copilot-mcp-restricted", version: "1" });
let credentialPath = "";

before(async () => {
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const address = daemon.address();
  assert.ok(address && typeof address !== "string");
  // Where the child reads its credential (`sessionScoutCredentialPath`), for this port and locator.
  const directory = join(childTmp, "mission-control-agent-capabilities", `scouts-${address.port}`);
  mkdirSync(directory, { recursive: true });
  credentialPath = join(directory, createHash("sha256").update(`session:${locator}`).digest("hex"));
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: {
      ...process.env,
      TMPDIR: childTmp,
      MISSION_HOME: home,
      HARNESS_HOME: home,
      MISSION_API_TOKEN: "stub-token",
      MISSION_PORT: String(address.port),
      MISSION_SESSION_ID: "sdk:copilot-mcp-restricted",
      MISSION_SCOUT_SESSION_LOCATOR: locator,
      [MISSION_MCP_ALLOWED_CALLS_ENV]: COPILOT_MISSION_MCP_TOOLS.join(","),
    } as Record<string, string>,
    stderr: "pipe",
  }));
});
after(async () => {
  await client.close();
  await new Promise<void>((resolve) => daemon.close(() => resolve()));
  rmSync(credentialPath, { force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(childTmp, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[]).map((item) => item.text).join("\n");
  return { isError: Boolean(result.isError), text };
}

test("only the tools Copilot's calls name are offered", async () => {
  const names = new Set((await client.listTools()).tools.map((tool) => tool.name));
  const offered = new Set(COPILOT_MISSION_MCP_TOOLS.map((entry) => entry.split(":")[0]!));
  assert.deepEqual([...names].sort(), [...offered].sort());
  for (const name of ["dispatch_task", "create_task", "request_input", "control_session", "report_status"]) {
    assert.equal(names.has(name), false, `${name} must not be offered`);
  }
});

test("without a readable credential an allowed call sends nothing to the daemon", async () => {
  rmSync(credentialPath, { force: true });
  requests.length = 0;
  const outcome = await call("list_tasks");
  assert.equal(outcome.isError, true);
  assert.match(outcome.text, /credential is not readable yet/);
  assert.equal(requests.length, 0);
});

test("with its credential an allowed call is sent tagged and signed, and an unlisted action is not sent", async () => {
  writeFileSync(credentialPath, "signed-credential\n");
  requests.length = 0;
  await call("list_tasks");
  assert.equal(requests.length, 1);
  assert.deepEqual({ tool: requests[0]!.tool, caller: requests[0]!.caller }, { tool: "list_tasks", caller: "signed-credential" });

  requests.length = 0;
  // `mission_settings` reports any failure as its own `unavailable` result; what matters is that
  // the write never left the server.
  const set = await call("mission_settings", { operation: "set", key: "voice.enabled", value: true });
  assert.match(set.text, /"ok":false/);
  assert.equal(requests.length, 0);
  // The same tool's allowed actions still go out.
  await call("mission_settings", { operation: "find", query: "voice" });
  assert.deepEqual(requests.map((request) => request.tool), ["mission_settings:find"]);
});
