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
/** A scripted answer for the next request to one path, instead of `200 []`. */
const scripted = new Map<string, { status: number; body: unknown }>();
const daemon = createServer((req: IncomingMessage, res) => {
  req.resume();
  req.on("end", () => {
    requests.push({
      url: req.url ?? "",
      tool: req.headers[MISSION_MCP_TOOL_HEADER] as string | undefined,
      caller: req.headers[MISSION_MCP_CALLER_HEADER] as string | undefined,
    });
    const reply = scripted.get(req.url ?? "");
    scripted.delete(req.url ?? "");
    res.writeHead(reply?.status ?? 200, { "content-type": "application/json" }).end(reply ? JSON.stringify(reply.body) : "[]");
  });
});
const client = new Client({ name: "copilot-mcp-restricted", version: "1" });
let credentialPath = "";

before(async () => {
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const address = daemon.address();
  assert.ok(address && typeof address !== "string");
  // Where the child reads its credential (`sessionScoutCredentialPath`), for this port and locator.
  const directory = join(home, "runtime", "agent-capabilities", `scouts-${address.port}`);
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
  const tools = (await client.listTools()).tools;
  const names = new Set(tools.map((tool) => tool.name));
  const offered = new Set(COPILOT_MISSION_MCP_TOOLS.map((entry) => entry.split(":")[0]!));
  assert.deepEqual([...names].sort(), [...offered].sort());
  // The Act tools are Copilot's since Phase 5; session control and session reads never are.
  for (const name of ["dispatch_task", "create_task", "request_input", "withdraw_question", "update_copilot_settings", "update_schedule", "set_schedule_enabled", "archive_schedule", "copilot_get_daemon_environment"]) {
    assert.equal(names.has(name), true, `${name} is offered`);
  }
  for (const name of ["control_session", "request_session_control", "read_sessions", "report_status", "publish_plan"]) {
    assert.equal(names.has(name), false, `${name} must not be offered`);
  }
  const askDesc = tools.find((tool) => tool.name === "request_input")?.description ?? "";
  assert.match(askDesc, /Never use request_input to ask for permission to inspect or steer other sessions/);
  assert.equal(askDesc.includes("request_session_control"), false, "Copilot's restricted server must not advertise request_session_control");
});

test("without a readable credential an allowed call sends nothing to the daemon", async () => {
  rmSync(credentialPath, { force: true });
  requests.length = 0;
  const outcome = await call("list_tasks");
  assert.equal(outcome.isError, true);
  assert.match(outcome.text, /credential is not readable yet/);
  assert.equal(requests.length, 0);
});

test("with its credential an allowed call is sent tagged and signed, and an unlisted tool is not sent", async () => {
  writeFileSync(credentialPath, "signed-credential\n");
  requests.length = 0;
  await call("list_tasks");
  assert.equal(requests.length, 1);
  assert.deepEqual({ tool: requests[0]!.tool, caller: requests[0]!.caller }, { tool: "list_tasks", caller: "signed-credential" });

  requests.length = 0;
  // A tool Copilot's calls do not name is refused before anything leaves the server.
  const control = await call("control_session", { sessionId: "sdk:other", action: "interrupt" });
  assert.equal(control.isError, true);
  assert.equal(requests.length, 0);
  // Each `mission_settings` action goes out tagged with its own call, the write included (Phase 5):
  // the daemon's gate and Settings > Trust decide whether a set applies.
  await call("mission_settings", { operation: "find", query: "voice" });
  await call("mission_settings", { operation: "set", key: "voice.enabled", value: true });
  assert.deepEqual(requests.map((request) => request.tool), ["mission_settings:find", "mission_settings:set"]);
});

test("update_schedule sends the whole definition to the Missions page's update route, tagged", async () => {
  writeFileSync(credentialPath, "signed-credential\n");
  requests.length = 0;
  await call("update_schedule", {
    scheduleId: "sched-1",
    name: "Weekly README check",
    expression: "0 9 * * 1",
    timezone: "UTC",
    template: { title: "Check the README", intent: "Check the README matches the scripts.", repoRoot: home },
  });
  assert.deepEqual(requests.map(({ url, tool }) => ({ url, tool })), [
    { url: "/mcp/schedules/sched-1/update", tool: "update_schedule" },
  ]);
});

test("update_copilot_settings validates with the route's own schema, so a value the route refuses never leaves the server", async () => {
  writeFileSync(credentialPath, "signed-credential\n");
  requests.length = 0;
  for (const args of [
    { dailyWake: { time: "25:00" } },
    { activeHours: { start: "9am" } },
    { tips: { perDay: 3 } },
    { teachingLevel: "guru" },
    { dailyWake: { enabled: true, model: "opus" } },
  ]) {
    const outcome = await call("update_copilot_settings", args);
    assert.equal(outcome.isError, true, JSON.stringify(args));
  }
  assert.equal(requests.length, 0);
  await call("update_copilot_settings", { dailyWake: { time: "08:30" }, activeHours: { start: "09:00", end: "17:00" } });
  assert.deepEqual(requests.map(({ url, tool }) => ({ url, tool })), [
    { url: "/mcp/copilot/settings", tool: "update_copilot_settings" },
  ]);
});

test("update_copilot_settings reports a save whose restart failed as saved, not as unchanged", async () => {
  writeFileSync(credentialPath, "signed-credential\n");
  scripted.set("/mcp/copilot/settings", { status: 409, body: { error: "Saved, but Copilot could not arrange its restart: busy", saved: true } });
  const partial = await call("update_copilot_settings", { tips: { enabled: false } });
  assert.equal(partial.isError, true);
  assert.equal(partial.text, "Saved, but not restarted (409): Saved, but Copilot could not arrange its restart: busy");
  scripted.set("/mcp/copilot/settings", { status: 403, body: { error: "a wake only suggests" } });
  const refused = await call("update_copilot_settings", { tips: { enabled: false } });
  assert.equal(refused.text, "Not changed (403): a wake only suggests");
});

test("copilot_get_daemon_environment sends a tagged, signed POST and adds the daemon-host visibility note", async () => {
  writeFileSync(credentialPath, "signed-credential\n");
  requests.length = 0;
  const payload = {
    daemon: { serviceVersion: "2.8.0", runtimeOrigin: "standalone", listen: { host: "127.0.0.1", port: 7317 } },
    host: { platform: "linux", arch: "x64", hostname: "devbox-04", user: "ubuntu", homeDir: "/home/ubuntu" },
    stateDir: { path: "/srv/mission-control", canonicalPath: "/srv/mission-control", configuredBy: "MISSION_HOME", isDefaultLocation: false },
    configOverrides: { active: ["MISSION_HOME"] },
    visibility: { browserHostVisible: false, rawEnvironmentExposed: false, secretContentsReadable: false },
  };
  scripted.set("/mcp/copilot/environment", { status: 200, body: payload });
  const ok = await call("copilot_get_daemon_environment", {});
  assert.equal(ok.isError, false);
  assert.deepEqual(requests, [{ url: "/mcp/copilot/environment", tool: "copilot_get_daemon_environment", caller: "signed-credential" }]);
  assert.match(ok.text, /\/srv\/mission-control/);
  assert.match(ok.text, /cannot observe the operator's browser machine/i);

  scripted.set("/mcp/copilot/environment", { status: 403, body: { error: "a wake only suggests" } });
  const refused = await call("copilot_get_daemon_environment", {});
  assert.equal(refused.isError, true);
  assert.equal(refused.text, "Not read (403): a wake only suggests");
});

test("an ordinary unrestricted server never offers copilot_get_daemon_environment and advertises request_session_control in request_input", async () => {
  const unrestricted = new Client({ name: "unrestricted-mcp", version: "1" });
  const env = { ...process.env, TMPDIR: childTmp, MISSION_HOME: home, HARNESS_HOME: home } as Record<string, string>;
  delete env[MISSION_MCP_ALLOWED_CALLS_ENV];
  delete env.MISSION_MCP_PROBE;
  await unrestricted.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env,
    stderr: "pipe",
  }));
  try {
    const tools = (await unrestricted.listTools()).tools;
    const names = new Set(tools.map((tool) => tool.name));
    assert.equal(names.has("copilot_get_daemon_environment"), false);
    assert.equal(names.has("request_session_control"), true, "unrestricted server offers request_session_control");
    const askDesc = tools.find((tool) => tool.name === "request_input")?.description ?? "";
    assert.match(askDesc, /Never use request_input to ask for permission to inspect or steer other sessions/);
    assert.ok(askDesc.includes("call request_session_control instead"), "unrestricted request_input points to request_session_control");
  } finally {
    await unrestricted.close();
  }
});
