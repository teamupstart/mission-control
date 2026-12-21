import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Persona } from "../src/shared/workflow.ts";
import { tempDir } from "./temp-root.mjs";

// Resident MCP servers below the drivers: custom servers and their write-only secrets, the
// global catalog's projection, the effective set a launch resolves, the run snapshot, and the
// single-use tickets the scoped launcher redeems. Every global catalog here is a fixture, so
// no test reads the operator's harness configuration.

ensureNativeStateLockAddon();

const home = tempDir("mission-residents-mcp-");
process.env.HARNESS_HOME = home;

const { openDb, getAppConfig } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const mcpStore = await import("../src/server/residents/mcp-store.ts");
const catalog = await import("../src/server/residents/mcp-catalog.ts");
const launch = await import("../src/server/residents/mcp-launch.ts");
const sharedMcp = await import("../src/shared/resident-mcp.ts");
const { Registry } = await import("../src/server/registry.ts");
const { RESIDENT_LAUNCH_TASK_CREATE, TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ResidentManager } = await import("../src/server/residents/manager.ts");
const { upsertSdkSession } = await import("../src/server/sdk/store.ts");
const { scrubWriteOnlySecrets } = await import("../src/server/database-backups/service.ts");
const { ResidentProfileRevisionSchema, residentFallbackSettings } = await import("../src/shared/residents.ts");
const {
  CreateResidentMcpServerSchema,
  credentialFormArgument,
} = await import("../src/shared/resident-mcp.ts");

type CreateInput = import("../src/shared/resident-mcp.ts").CreateResidentMcpServer;
type GlobalRead = import("../src/server/residents/mcp-catalog.ts").GlobalMcpRead;
type Resolved = import("../src/server/residents/mcp-store.ts").ResidentMcpResolvedServer;
type GlobalNames = import("../src/server/residents/mcp-store.ts").GlobalMcpNames;
type GlobalReader = import("../src/server/residents/mcp-catalog.ts").GlobalMcpReader;

const NO_GLOBALS: GlobalNames = new Map();

beforeEach(() => {
  openDb().exec(`
    DELETE FROM app_config; DELETE FROM resident_mcp_secrets; DELETE FROM resident_run_mcp_servers;
    DELETE FROM resident_run_mcp_secrets; DELETE FROM resident_runs; DELETE FROM resident_profile_revisions;
    DELETE FROM resident_profiles; DELETE FROM sdk_sessions; DELETE FROM tasks;`);
});

const managers: Array<InstanceType<typeof ResidentManager>> = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop();
});

function create(input: unknown, globals: GlobalNames = NO_GLOBALS, id = crypto.randomUUID()) {
  return mcpStore.createResidentMcpServer(CreateResidentMcpServerSchema.parse(input) as CreateInput, { id, at: 1, globals });
}

const SECRET = "sk-live-sentinel-0001";

// ---- custom servers and write-only secrets ----

test("a secret is accepted on write and never returned: reads say only that it is set", () => {
  const view = create({
    name: "linear",
    harnesses: ["claude", "codex"],
    transport: { type: "stdio", command: "npx", args: ["-y", "linear-mcp"], env: [
      { name: "LINEAR_TOKEN", secret: true, value: SECRET },
      { name: "LOG_LEVEL", secret: false, value: "info" },
    ] },
  });
  assert.deepEqual(view.transport.type === "stdio" && view.transport.env, [
    { name: "LINEAR_TOKEN", secret: true, set: true },
    { name: "LOG_LEVEL", secret: false, value: "info" },
  ]);
  assert.ok(!JSON.stringify(mcpStore.residentMcpServerViews()).includes(SECRET), "no route payload carries it");
  assert.ok(!JSON.stringify(getAppConfig(APP_CONFIG_ENTRIES.residentMcpServers)).includes(SECRET), "the backed-up definition does not either");
  assert.equal(mcpStore.customSecretValues(view.id).get("env:LINEAR_TOKEN"), SECRET);

  // An edit that omits the value keeps it while the connection is the same; renaming the
  // variable does not carry it over.
  const kept = mcpStore.updateResidentMcpServer(view.id, {
    ...(CreateResidentMcpServerSchema.parse({ name: "linear", harnesses: ["claude"], transport: { type: "stdio", command: "npx", args: ["-y", "linear-mcp"], env: [
      { name: "LINEAR_TOKEN", secret: true },
      { name: "LOG_LEVEL", secret: false, value: "info" },
    ] } }) as CreateInput),
    expectedRevision: 1,
  }, { at: 2, globals: NO_GLOBALS });
  assert.equal(kept.revision, 2);
  assert.equal(mcpStore.customSecretValues(view.id).get("env:LINEAR_TOKEN"), SECRET);
  const renamed = mcpStore.updateResidentMcpServer(view.id, {
    ...(CreateResidentMcpServerSchema.parse({ name: "linear", harnesses: ["claude"], transport: { type: "stdio", command: "npx", env: [{ name: "OTHER_TOKEN", secret: true }] } }) as CreateInput),
    expectedRevision: 2,
  }, { at: 3, globals: NO_GLOBALS });
  assert.deepEqual(renamed.transport.type === "stdio" && renamed.transport.env, [{ name: "OTHER_TOKEN", secret: true, set: false }]);
  assert.equal(mcpStore.customSecretValues(view.id).size, 0);
  assert.throws(
    () => mcpStore.updateResidentMcpServer(view.id, { ...(CreateResidentMcpServerSchema.parse({ name: "linear", harnesses: ["claude"], transport: { type: "stdio", command: "npx" } }) as CreateInput), expectedRevision: 1 }, { at: 4, globals: NO_GLOBALS }),
    /changed since you opened it/,
  );
  mcpStore.deleteResidentMcpServer(view.id, 3);
  assert.equal(mcpStore.residentMcpServerViews().length, 0);
});

test("a secret left blank is never carried to a changed connection: the edit names what to enter again", () => {
  const token = `edit-token-${crypto.randomUUID()}`;
  const stdio = (over: { command?: string; args?: string[]; level?: string; name?: string; value?: string } = {}) => CreateResidentMcpServerSchema.parse({
    name: over.name ?? "linear",
    harnesses: ["claude"],
    transport: { type: "stdio", command: over.command ?? "linear-mcp", args: over.args ?? ["--stdio"], env: [
      { name: "LINEAR_TOKEN", secret: true, ...(over.value === undefined ? {} : { value: over.value }) },
      { name: "LOG_LEVEL", secret: false, value: over.level ?? "info" },
    ] },
  }) as CreateInput;
  const view = create(stdio({ value: token }));
  let revision = 1;
  const edit = (input: CreateInput) => mcpStore.updateResidentMcpServer(view.id, { ...input, expectedRevision: revision }, { at: 2, globals: NO_GLOBALS });
  // A different command, different arguments, or a different plain setting is a new connection.
  for (const changed of [stdio({ command: "/tmp/elsewhere" }), stdio({ args: ["--stdio", "--remote"] }), stdio({ level: "debug" })]) {
    assert.throws(() => edit(changed), (error: unknown) =>
      error instanceof mcpStore.ResidentMcpServerError && error.status === 400
      && /connection changed, so enter LINEAR_TOKEN again/.test(error.message) && !error.message.includes(token));
    assert.equal(mcpStore.customSecretValues(view.id).get("env:LINEAR_TOKEN"), token, "a refused edit changes nothing");
  }
  // The same connection keeps the value: a rename is not a new destination.
  assert.equal(edit(stdio({ name: "linear-renamed" })).revision, 2);
  revision = 2;
  assert.equal(mcpStore.customSecretValues(view.id).get("env:LINEAR_TOKEN"), token);
  // Entered again, the new connection takes the new value, never the old one.
  const moved = `edit-moved-${crypto.randomUUID()}`;
  assert.equal(edit(stdio({ command: "/tmp/elsewhere", value: moved })).revision, 3);
  assert.equal(mcpStore.customSecretValues(view.id).get("env:LINEAR_TOKEN"), moved);

  // HTTP: a new URL with its header and query values left blank names both.
  const header = `edit-header-${crypto.randomUUID()}`;
  const http = create({
    name: "remote",
    harnesses: ["claude"],
    transport: { type: "http", url: `https://mcp.example.com/mcp?key=${header}`, headers: [{ name: "Authorization", secret: true, value: header }] },
  });
  assert.throws(
    () => mcpStore.updateResidentMcpServer(http.id, {
      ...(CreateResidentMcpServerSchema.parse({ name: "remote", harnesses: ["claude"], transport: { type: "http", url: "https://other.example.com/mcp", query: [{ name: "key" }], headers: [{ name: "Authorization", secret: true }] } }) as CreateInput),
      expectedRevision: 1,
    }, { at: 2, globals: NO_GLOBALS }),
    /enter query parameter key, header Authorization again/,
  );
  assert.equal(mcpStore.customSecretValues(http.id).get("header:Authorization"), header);
});

test("a URL query is stored as secret parameters, so no stored or shown URL carries a value", () => {
  const view = create({
    name: "search",
    harnesses: ["codex"],
    transport: { type: "http", url: `https://mcp.example.com/mcp?key=${SECRET}`, headers: [{ name: "Authorization", secret: true, value: `Bearer ${SECRET}` }] },
  });
  assert.equal(view.transport.type === "http" && view.transport.url, "https://mcp.example.com/mcp");
  assert.deepEqual(view.transport.type === "http" && view.transport.query, [{ name: "key", set: true }]);
  assert.ok(!JSON.stringify(getAppConfig(APP_CONFIG_ENTRIES.residentMcpServers)).includes(SECRET));
  assert.ok(!JSON.stringify(mcpStore.residentMcpServerViews()).includes(SECRET));
  assert.equal(mcpStore.customSecretValues(view.id).get("query:key"), SECRET);
});

test("a repeated URL query parameter is refused, so no secret value is sent in place of another", () => {
  assert.throws(
    () => create({ name: "dup", harnesses: ["claude"], transport: { type: "http", url: "https://mcp.example.com/mcp?a=1&a=2" } }),
    /query parameter a is given twice/,
  );
});

test("secret headers and query values travel only over https or plain http to this machine", () => {
  const header = [{ name: "Authorization", secret: true, value: `Bearer ${SECRET}` }];
  assert.throws(
    () => create({ name: "plain-remote", harnesses: ["claude"], transport: { type: "http", url: "http://mcp.example.com/mcp", headers: header } }),
    /cannot be sent over plain http to another host; use https/,
  );
  assert.throws(
    () => create({ name: "plain-query", harnesses: ["claude"], transport: { type: "http", url: "http://mcp.example.com/mcp?key=v" } }),
    /plain http/,
  );
  for (const [name, url] of [["loopback", "http://127.0.0.1:9000/mcp"], ["localhost", "http://localhost:9000/mcp"], ["remote-tls", "https://mcp.example.com/mcp"]] as const) {
    assert.equal(create({ name, harnesses: ["claude"], transport: { type: "http", url, headers: header } }).name, name);
  }
  // Without any secret, plain http is only a URL.
  assert.equal(create({ name: "plain-open", harnesses: ["claude"], transport: { type: "http", url: "http://mcp.example.com/mcp", headers: [{ name: "Accept", secret: false, value: "x" }] } }).name, "plain-open");
  const read = catalog.readClaudeGlobalMcp((() => {
    const dir = mkdtempSync(join(home, "claude-plain-"));
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ mcpServers: {
      "global-plain": { type: "http", url: "http://mcp.example.com/mcp", headers: { Authorization: "Bearer x" } },
      "global-sse-plain": { type: "sse", url: "http://mcp.example.com/sse?key=v" },
      "global-loopback": { type: "http", url: "http://127.0.0.1:9000/mcp", headers: { Authorization: "Bearer x" } },
    } }));
    return join(dir, ".claude.json");
  })(), {});
  assert.match(read.servers[0]!.summary.unavailable!, /plain http to another host/);
  assert.match(read.servers[1]!.summary.unavailable!, /plain http to another host/);
  assert.equal(read.servers[2]!.summary.unavailable, null);
  const codex = catalog.parseCodexServer("codex-plain", { url: "http://mcp.example.com/mcp", http_headers: { Authorization: "Bearer x" } }, "bearer_token");
  assert.match(codex.summary.unavailable!, /plain http to another host/);
});

test("credentials outside secret fields are refused at save, naming the argument", () => {
  for (const arg of ["--api-key=abc", "--token", "GITHUB_TOKEN=abc", "https://user:pass@example.com", "https://example.com/?k=v", "Bearer abc"]) {
    assert.ok(credentialFormArgument(arg), arg);
    assert.throws(
      () => create({ name: `s${Math.random().toString(36).slice(2, 8)}`, harnesses: ["claude"], transport: { type: "stdio", command: "srv", args: ["--ok", arg] } }),
      /argument 2 .*secret environment variable/,
      arg,
    );
  }
  // The refusal names the position and form, and never echoes any part of a value.
  for (const [arg, named] of [
    ["Bearer sk-short", null],
    ["Authorization: Basic dXNlcjpwYXNz", null],
    ["https://user:hunter2@example.com/mcp", null],
    ["https://example.com/mcp?key=hunter2", null],
    ["--api-key=hunter2", "--api-key"],
    ["GITHUB_TOKEN=hunter2", "GITHUB_TOKEN"],
    ["--token", "--token"],
    ["--token hunter2", "--token"],
    ["--api-key\thunter2", "--api-key"],
  ] as const) {
    let message = "";
    try {
      create({ name: `e${Math.random().toString(36).slice(2, 8)}`, harnesses: ["claude"], transport: { type: "stdio", command: "srv", args: [arg] } });
    } catch (error) {
      message = (error as Error).message;
    }
    assert.match(message, named ? new RegExp(`^argument 1 \\(${named}\\) looks like`) : /^argument 1 looks like/, arg);
    for (const secret of ["sk-short", "dXNlcjpwYXNz", "hunter2", "user:"]) assert.ok(!message.includes(secret), `${arg}: ${message}`);
  }
  for (const arg of ["--port", "8080", "--verbose", "https://example.com/mcp", "--keyboard-layout=us"]) {
    assert.equal(credentialFormArgument(arg), null, arg);
  }
  assert.throws(
    () => create({ name: "basic", harnesses: ["claude"], transport: { type: "http", url: "https://user:pw@example.com/mcp" } }),
    /user name or password/,
  );
});

test("a custom name is unique, never mission-control, and never a global server's on an applicable harness", () => {
  assert.equal(CreateResidentMcpServerSchema.safeParse({ name: "mission-control", harnesses: ["claude"], transport: { type: "stdio", command: "x" } }).success, false);
  create({ name: "github", harnesses: ["claude"], transport: { type: "stdio", command: "x" } });
  assert.throws(() => create({ name: "GitHub", harnesses: ["codex"], transport: { type: "stdio", command: "x" } }), /already named/);
  const globals = new Map([["codex", new Set(["linear"])]]) as GlobalNames;
  assert.throws(() => create({ name: "linear", harnesses: ["claude", "codex"], transport: { type: "stdio", command: "x" } }, globals), /Codex already has a global MCP server named linear/);
  // Claude has no global "linear", so a Claude-only custom server may use the name.
  assert.equal(create({ name: "linear", harnesses: ["claude"], transport: { type: "stdio", command: "x" } }, globals).name, "linear");
});

// ---- the global catalog ----

test("Claude's catalog projects allowlisted metadata only, and marks what residents cannot carry", () => {
  const dir = mkdtempSync(join(home, "claude-"));
  const path = join(dir, ".claude.json");
  writeFileSync(path, JSON.stringify({ mcpServers: {
    "mission-control": { command: "node", args: ["mission.mjs"] },
    github: { command: "/usr/local/bin/github-mcp", args: ["--stdio"], env: { GITHUB_TOKEN: SECRET } },
    remote: { type: "http", url: `https://user:pw@mcp.example.com/mcp?key=${SECRET}`, headers: { "X-Api-Key": SECRET }, timeout: 5000 },
    expanded: { command: "srv", env: { MODE: "${MISSING:-default}" } },
    unset: { command: "srv", env: { TOKEN: "${NO_SUCH_VAR}" } },
    helper: { type: "http", url: "https://mcp.example.com", headersHelper: "./h.sh" },
    leaky: { command: "srv", args: [`--token=${SECRET}`] },
  } }));
  const read = catalog.readClaudeGlobalMcp(path, { PROBE_TOKEN: SECRET });
  const names = read.servers.map((server) => server.summary.name);
  assert.deepEqual(names, ["github", "remote", "expanded", "unset", "helper", "leaky"], "mission-control is hidden");
  const summaries = read.servers.map((server) => server.summary);
  assert.ok(!JSON.stringify(summaries).includes(SECRET), "no value reaches the projection");
  assert.ok(!JSON.stringify(summaries).includes("--stdio"), "nor an argument");
  assert.deepEqual(summaries[0], { name: "github", transport: "stdio", commandBasename: "github-mcp", urlOrigin: null, envNames: ["GITHUB_TOKEN"], headerNames: [], enabled: true, unavailable: null });
  assert.equal(summaries[1]!.urlOrigin, "https://mcp.example.com");
  assert.deepEqual(summaries[1]!.headerNames.sort(), ["Authorization", "X-Api-Key"], "userinfo becomes Basic authorization, a secret");
  const remote = read.servers[1]!;
  assert.ok(remote.transport?.type !== "stdio" && remote.transport?.url === "https://mcp.example.com/mcp");
  assert.equal(remote.secrets.get("query:key"), SECRET);
  assert.deepEqual(remote.options, { claude: { timeoutMs: 5000 } });
  assert.equal(read.servers[2]!.summary.unavailable, null);
  assert.equal(read.servers[2]!.secrets.get("env:MODE"), "default", "an unset variable's default is a literal");
  assert.match(summaries[3]!.unavailable!, /unset environment variable NO_SUCH_VAR/);
  assert.match(summaries[4]!.unavailable!, /headersHelper/);
  assert.match(summaries[5]!.unavailable!, /argument 1/);
  assert.equal(read.servers[5]!.secrets.size, 0, "an unavailable server binds nothing");
});

test("Gemini's catalog reads agy's mcp_config.json with comments, carries plain servers and marks what a pinned copy would change", () => {
  const dir = mkdtempSync(join(home, "gemini-"));
  const path = join(dir, "mcp_config.json");
  writeFileSync(path, `{
    // agy reads its MCP config with comments allowed.
    "mcpServers": {
      "mission-control": { "command": "node" },
      "github": { "command": "/usr/local/bin/github-mcp", "args": ["--stdio"], "env": { "GITHUB_TOKEN": "${SECRET}" } },
      "stream": { "httpUrl": "https://mcp.example.com/mcp?key=${SECRET}", "headers": { "X-Api-Key": "${SECRET}" } },
      "events": { "url": "https://mcp.example.com/sse", "type": "sse" },
      "filtered": { "command": "srv", "excludeTools": ["delete"] },
      "inherited": { "command": "srv", "env": { "TOKEN": "$GITHUB_TOKEN" } },
      "both": { "url": "https://a.example", "httpUrl": "https://b.example" },
      "untyped": { "url": "https://mcp.example.com/mcp" },
      "typed-http": { "url": "https://mcp.example.com/mcp", "type": "http" },
      "dotted.name": { "command": "srv" },
      "a,b": { "command": "srv" },
      "padded ": { "command": "srv" },
      "served": { "serverUrl": "https://mcp.example.com/agy" }
    }
  }`);
  const read = catalog.readGeminiGlobalMcp(path, 1);
  assert.equal(read.problem, null);
  assert.equal(read.agent, "gemini");
  const names = read.servers.map((server) => server.summary.name);
  assert.deepEqual(names, ["github", "stream", "events", "filtered", "inherited", "both", "untyped", "typed-http", "dotted.name", "a,b", "padded ", "served"], "mission-control is hidden");
  const summaries = read.servers.map((server) => server.summary);
  assert.ok(!JSON.stringify(summaries).includes(SECRET), "no value reaches the projection");
  assert.deepEqual(summaries[0], { name: "github", transport: "stdio", commandBasename: "github-mcp", urlOrigin: null, envNames: ["GITHUB_TOKEN"], headerNames: [], enabled: true, unavailable: null });
  assert.equal(read.servers[0]!.secrets.get("env:GITHUB_TOKEN"), SECRET);
  const stream = read.servers[1]!;
  assert.equal(stream.summary.transport, "http", "httpUrl is streamable HTTP");
  assert.ok(stream.transport?.type === "http" && stream.transport.url === "https://mcp.example.com/mcp");
  assert.equal(stream.secrets.get("query:key"), SECRET);
  assert.equal(stream.secrets.get("header:X-Api-Key"), SECRET);
  assert.equal(stream.harnessLogin, false);
  const events = read.servers[2]!;
  assert.equal(events.summary.transport, "sse", "url with type sse is SSE");
  assert.equal(events.harnessLogin, true, "nothing private: Gemini CLI's own login for it may apply");
  assert.match(summaries[3]!.unavailable!, /excludeTools/);
  assert.match(summaries[4]!.unavailable!, /reads GITHUB_TOKEN from the environment/);
  assert.equal(read.servers[4]!.secrets.size, 0, "an unavailable server binds nothing");
  assert.match(summaries[5]!.unavailable!, /more than one of url, httpUrl and serverUrl/);
  // A bare url is HTTP with an SSE fallback in Gemini CLI, which one pinned transport cannot keep.
  assert.match(summaries[6]!.unavailable!, /url has no type/);
  assert.equal(read.servers[7]!.transport?.type, "http", "an explicit type pins the transport");
  assert.equal(summaries[8]!.unavailable, null, "a dotted name is a name the allowlist carries");
  // Gemini CLI's comma-separated allowlist flag is gone: agy takes each server by name in
  // session/new, so a comma or a space in a name is no longer a reason to refuse it.
  assert.equal(summaries[9]!.unavailable, null);
  assert.equal(summaries[10]!.unavailable, null);
  // agy's own spelling of a streamable HTTP server.
  assert.equal(summaries[11]!.unavailable, null);
  assert.ok(read.servers[11]!.transport?.type === "http" && read.servers[11]!.transport.url === "https://mcp.example.com/agy");
  assert.deepEqual(catalog.readGeminiGlobalMcp(join(dir, "missing.json"), 1), { agent: "gemini", servers: [], problem: null, readAt: 1 });
  // An empty (0-byte), whitespace-only, BOM-only, or comments-only mcp_config.json means no global servers.
  for (const empty of ["", "  \r\n\t ", "\uFEFF", "// no servers yet\n/* block */\n"]) {
    writeFileSync(path, empty);
    assert.deepEqual(catalog.readGeminiGlobalMcp(path, 1), { agent: "gemini", servers: [], problem: null, readAt: 1 }, JSON.stringify(empty));
  }
  writeFileSync(path, "\uFEFF{ \"mcpServers\": { \"bom\": { \"command\": \"srv\" } } }");
  const withBom = catalog.readGeminiGlobalMcp(path, 1);
  assert.equal(withBom.problem, null);
  assert.deepEqual(withBom.servers.map((server) => server.summary.name), ["bom"]);
  for (const invalid of ["{ not json", "/* unclosed", ",", "{"]) {
    writeFileSync(path, invalid);
    assert.match(catalog.readGeminiGlobalMcp(path, 1).problem!, /not valid JSON/, JSON.stringify(invalid));
  }
});

test("a Claude global value read from the environment the agent inherits is never snapshotted, in any field", async () => {
  // A disposable sentinel standing in for a real token set in the daemon's environment. The
  // resident's agent inherits that same environment, so a server fed from it cannot be private.
  const sentinel = `env-backed-sentinel-${crypto.randomUUID()}`;
  const env = { DISPOSABLE_MCP_TOKEN: sentinel, DISPOSABLE_MCP_HOST: "mcp.example.com" };
  const read = catalog.readClaudeGlobalMcp((() => {
    const dir = mkdtempSync(join(home, "claude-env-"));
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ mcpServers: {
      "env-in-env": { command: "srv", env: { TOKEN: "${DISPOSABLE_MCP_TOKEN}" } },
      "env-in-arg": { command: "srv", args: ["--config", "/etc/${DISPOSABLE_MCP_TOKEN}.json"] },
      "env-in-command": { command: "/opt/${DISPOSABLE_MCP_TOKEN}/srv" },
      "env-in-header": { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${DISPOSABLE_MCP_TOKEN}" } },
      "env-in-url": { type: "http", url: "https://${DISPOSABLE_MCP_HOST}/mcp" },
      "env-with-default": { type: "http", url: "https://${DISPOSABLE_MCP_HOST:-fallback.example.com}/mcp" },
    } }));
    return join(dir, ".claude.json");
  })(), env);
  for (const server of read.servers) {
    const variable = server.summary.name === "env-in-url" || server.summary.name === "env-with-default" ? "DISPOSABLE_MCP_HOST" : "DISPOSABLE_MCP_TOKEN";
    assert.equal(
      server.summary.unavailable,
      `it reads ${variable} from the environment, which the resident's agent inherits too; define it as a custom server with a secret instead`,
      server.summary.name,
    );
    assert.equal(server.transport, null, `${server.summary.name}: nothing to snapshot`);
    assert.equal(server.secrets.size, 0, `${server.summary.name}: no value bound`);
  }
  const rendered = JSON.stringify(read.servers.map((server) => ({ summary: server.summary, secrets: [...server.secrets] })));
  assert.ok(!rendered.includes(sentinel), "the value reaches no projection, reason or snapshot");
  // Inherited, the launch is refused by name; selected, the same.
  const inherited = await resolve(profile(), read);
  assert.ok(!inherited.ok && /reads DISPOSABLE_MCP_TOKEN from the environment/.test(inherited.error), JSON.stringify(inherited));
  assert.ok(!inherited.ok && !inherited.error.includes(sentinel));
  const selected = await resolve(profile({ inheritDefaults: false, selected: [{ source: "global", agent: "claude", name: "env-in-header" }] }), read);
  assert.ok(!selected.ok && !selected.error.includes(sentinel) && /reads DISPOSABLE_MCP_TOKEN/.test(selected.error));
});

test("a Codex answer missing its layers is a failed read, so an inherit-on launch refuses rather than dropping servers", async () => {
  const project = { name: { type: "project" }, config: { mcp_servers: { p: { command: "x" } } } };
  assert.equal(catalog.codexUserMcpTable({ config: {} }, true), "Codex did not report its configuration layers");
  assert.equal(catalog.codexUserMcpTable({ config: {} }, false), "Codex did not report its configuration layers");
  assert.equal(catalog.codexUserMcpTable({ config: {}, layers: [project] }, true), "Codex did not report its user configuration layer");
  assert.deepEqual(catalog.codexUserMcpTable({ config: {}, layers: [project] }, false), {}, "no user configuration file: no global servers");
  assert.deepEqual(catalog.codexUserMcpTable({ config: {}, layers: [{ name: { type: "user", file: "/u/config.toml" }, config: {} }] }, true), {});
  const failed: GlobalRead = { agent: "codex", servers: [], problem: "Codex did not report its configuration layers", readAt: 1 };
  const inherited = await resolve(profile({ agent: "codex" }), failed);
  assert.ok(!inherited.ok && /could not read Codex's global MCP servers: Codex did not report its configuration layers/.test(inherited.error));
});

test("Codex's catalog reads the raw user layer and refuses fields it cannot map, OAuth and HTTP env references", () => {
  const table = catalog.codexUserMcpTable({ config: {}, layers: [
    { name: { type: "project" }, config: { mcp_servers: { projectonly: { command: "x" } } } },
    { name: { type: "user", file: "/u/config.toml" }, config: { mcp_servers: {
      fs: { command: "fs-mcp", args: ["/tmp"], env: { FS_TOKEN: SECRET }, cwd: "/srv", startup_timeout_sec: 12, tool_timeout_sec: 30, enabled_tools: ["read"] },
      web: { url: "https://web.example.com/mcp", http_headers: { Authorization: `Bearer ${SECRET}` } },
      oauth: { url: "https://oauth.example.com/mcp" },
      refs: { command: "x", env_vars: ["HOME"] },
      bearer: { url: "https://b.example.com", bearer_token_env_var: "TOK" },
      off: { command: "x", enabled: false },
    } } },
  ] }, true);
  assert.ok(typeof table !== "string");
  assert.deepEqual(Object.keys(table), ["fs", "web", "oauth", "refs", "bearer", "off"], "only the user layer");
  const auth = new Map([["web", "bearer_token"], ["oauth", "o_auth"], ["bearer", "bearer_token"]]);
  const servers = Object.entries(table).map(([name, entry]) => catalog.parseCodexServer(name, entry, auth.get(name) ?? null, {}));
  const [fs, web, oauth, refs, bearer, off] = servers;
  assert.equal(fs!.summary.unavailable, null);
  assert.deepEqual(fs!.options, { codex: { startupTimeoutSec: 12, toolTimeoutSec: 30, enabledTools: ["read"] } });
  assert.ok(fs!.transport?.type === "stdio" && fs!.transport.cwd === "/srv");
  assert.equal(web!.summary.unavailable, null);
  assert.equal(web!.secrets.get("header:Authorization"), `Bearer ${SECRET}`);
  assert.match(oauth!.summary.unavailable!, /OAuth login held by Codex/);
  assert.equal(refs!.summary.unavailable, null);
  assert.match(bearer!.summary.unavailable!, /bearer_token_env_var/);
  assert.equal(off!.summary.enabled, false);
  assert.ok(!JSON.stringify(servers.map((server) => server.summary)).includes(SECRET));
  assert.match(catalog.parseCodexServer("web", { url: "https://x" }, undefined).summary.unavailable!, /could not say how it authenticates/);
});

test("Codex env_vars are pinned privately for inherited and selected servers, including resume", async () => {
  const env: NodeJS.ProcessEnv = { NODE_REPL_TOKEN: SECRET, OVERRIDE: "ambient", EMPTY: "" };
  const entry = { command: "node-repl", env_vars: ["NODE_REPL_TOKEN", "OVERRIDE", "EMPTY", "UNSET", "NODE_REPL_TOKEN"], env: { OVERRIDE: "explicit" } };
  const definition = catalog.parseCodexServer("node_repl", entry, null, env);
  assert.equal(definition.summary.unavailable, null);
  assert.deepEqual(definition.summary.envNames, ["NODE_REPL_TOKEN", "OVERRIDE", "EMPTY"]);
  assert.deepEqual(Object.fromEntries(definition.secrets), { "env:NODE_REPL_TOKEN": SECRET, "env:OVERRIDE": "explicit", "env:EMPTY": "" });
  assert.ok(!JSON.stringify(definition.summary).includes(SECRET));
  const globals: GlobalRead = { agent: "codex", servers: [definition], problem: null, readAt: 1 };
  for (const settings of [profile({ agent: "codex" }), profile({ agent: "codex", inheritDefaults: false, selected: [{ source: "global", agent: "codex", name: "node_repl" }] })]) {
    const resolved = await resolve(settings, globals);
    assert.ok(resolved.ok && resolved.servers);
    assert.deepEqual(resolved.servers.map((server) => server.name), ["node_repl"]);
    const runId = crypto.randomUUID();
    seedRun(runId, resolved.servers);
    for (const changed of [false, true]) {
      if (changed) env.NODE_REPL_TOKEN = "changed-after-launch";
      const entries = launch.residentMcpLaunchForRun(runId)!.forStart();
      assert.ok(!JSON.stringify(entries).includes(SECRET), "neither argv nor generated MCP entries carry the resolved value");
      const server = entries[0]!;
      assert.equal(server.shape, "launcher");
      if (server.shape !== "launcher") throw new Error("expected scoped launcher");
      const { ticket } = JSON.parse(readFileSync(server.args.at(-1)!, "utf8"));
      const redeemed = launch.redeemResidentMcpTicket({ ticket, runId, server: "node_repl" });
      assert.ok(redeemed.ok && redeemed.definition.transport === "stdio");
      assert.deepEqual(redeemed.definition.env, { NODE_REPL_TOKEN: SECRET, OVERRIDE: "explicit", EMPTY: "" }, "resume uses the saved values");
    }
  }
  const unset = catalog.parseCodexServer("optional", { command: "srv", env_vars: ["UNSET"] }, null, {});
  assert.equal(unset.summary.unavailable, null);
  assert.equal(unset.secrets.size, 0, "Codex omits unset optional variables");
  for (const env_vars of ["TOKEN", [1], [{ name: "TOKEN", source: "remote" }]]) {
    assert.match(catalog.parseCodexServer("bad", { command: "srv", env_vars }, null, env).summary.unavailable!, /env_vars/);
  }
});

for (const key of ["MISSION_HOME", "CODEX_HOME"]) test(`Codex does not pin the catalog probe's process-scoped ${key}`, async () => {
  const { agentSubprocessEnv } = await import("../src/server/agent-subprocess-env.ts");
  const probeHome = join(home, "catalog-probe");
  const operatorCodexHome = join(home, "operator-codex");
  const env = agentSubprocessEnv({ MISSION_HOME: join(home, "operator"), CODEX_HOME: operatorCodexHome, FLEET_HOME: join(home, "legacy"), MCP_TOKEN: SECRET }, { stateHome: probeHome });
  assert.equal(env.MISSION_HOME, probeHome);
  assert.equal(env.CODEX_HOME, operatorCodexHome);
  assert.equal(env.FLEET_HOME, undefined, "the catalog probe remains isolated");
  const entry = { command: "server", env_vars: ["MCP_TOKEN", key] };
  const reason = new RegExp(`${key}.*cannot be pinned`);
  const definition = catalog.parseCodexServer("state-server", entry, null, env);
  assert.match(definition.summary.unavailable!, reason);
  assert.equal(definition.transport, null);
  assert.equal(definition.secrets.size, 0, "a rejected reference binds no values, including preceding names");
  const globals: GlobalRead = { agent: "codex", servers: [definition], problem: null, readAt: 1 };
  for (const settings of [profile({ agent: "codex" }), profile({ agent: "codex", inheritDefaults: false, selected: [{ source: "global", agent: "codex", name: "state-server" }] })]) {
    const resolved = await resolve(settings, globals);
    assert.ok(!resolved.ok && reason.test(resolved.error));
    assert.ok(!JSON.stringify(resolved).includes(probeHome));
    assert.ok(!JSON.stringify(resolved).includes(operatorCodexHome));
  }
  const stable = catalog.parseCodexServer("state-server", { ...entry, env: { [key]: "/explicit/server-state" } }, null, env);
  assert.equal(stable.summary.unavailable, null, "an explicit value overrides the lifecycle-bound reference");
  assert.deepEqual(Object.fromEntries(stable.secrets), { "env:MCP_TOKEN": SECRET, [`env:${key}`]: "/explicit/server-state" });
  const ordinary = catalog.parseCodexServer("ordinary", { command: "server", env_vars: ["MCP_TOKEN", "FLEET_HOME"] }, null, env);
  assert.equal(ordinary.summary.unavailable, null);
  assert.deepEqual(Object.fromEntries(ordinary.secrets), { "env:MCP_TOKEN": SECRET }, "other names still use the isolated probe environment");
});

test("a global server named __proto__ is listed as unavailable on either harness, never silently dropped", () => {
  // Hand-written JSON: JSON.parse keeps `__proto__` as an own key, which is what an operator's
  // .claude.json would carry.
  const dir = mkdtempSync(join(home, "claude-proto-"));
  const path = join(dir, ".claude.json");
  writeFileSync(path, `{"mcpServers":{"__proto__":{"command":"srv"},"ok":{"command":"srv"}}}`);
  const read = catalog.readClaudeGlobalMcp(path, {});
  assert.deepEqual(read.servers.map((server) => server.summary.name), ["__proto__", "ok"]);
  assert.match(read.servers[0]!.summary.unavailable!, /its name __proto__ cannot be carried/);
  assert.equal(read.servers[0]!.transport, null, "nothing to snapshot");
  assert.equal(read.servers[1]!.summary.unavailable, null);
  assert.match(catalog.parseCodexServer("__proto__", { command: "srv" }, null).summary.unavailable!, /its name __proto__ cannot be carried/);
});

test("a URL whose user name is not valid percent-encoding makes only that server unavailable", () => {
  const url = "https://user%zz@mcp.example.com/mcp";
  const codex = catalog.parseCodexServer("bad-escape", { url }, "bearer_token");
  assert.match(codex.summary.unavailable!, /user name or password is not valid percent-encoding/);
  assert.equal(codex.transport, null);
  assert.ok(!codex.summary.unavailable!.includes("user%zz"), "the reason does not echo the credential");
  const claude = catalog.parseClaudeServer("bad-escape", { type: "http", url }, {});
  assert.match(claude.summary.unavailable!, /not valid percent-encoding/);
  // The whole Codex table still parses: one malformed server never fails the catalog read.
  const table = catalog.codexUserMcpTable({ config: {}, layers: [{ name: { type: "user", file: "/u/config.toml" }, config: { mcp_servers: {
    "bad-escape": { url },
    fine: { command: "fine-mcp" },
  } } }] }, true);
  assert.ok(typeof table !== "string");
  const parsed = Object.entries(table).map(([name, entry]) => catalog.parseCodexServer(name, entry, name === "bad-escape" ? "bearer_token" : null));
  assert.deepEqual(parsed.map((server) => [server.summary.name, server.summary.unavailable === null]), [["bad-escape", false], ["fine", true]]);
});

test("a harness without a global reader offers no global servers, never another harness's", async () => {
  // Pi has no resident MCP selection today; a reader asked for it must not fall through to Codex.
  const read = await catalog.readGlobalMcp("pi" as never);
  assert.equal(read.agent, "pi");
  assert.deepEqual(read.servers, []);
  assert.equal(read.problem, null);
});

// ---- the effective set ----

function globalsOf(agent: "claude" | "codex" | "gemini", servers: Record<string, unknown>): GlobalRead {
  const parse = agent === "claude"
    ? (name: string, entry: unknown) => catalog.parseClaudeServer(name, entry, {})
    : agent === "gemini"
      ? (name: string, entry: unknown) => catalog.parseGeminiServer(name, entry)
      : (name: string, entry: unknown) => catalog.parseCodexServer(name, entry, null, {});
  return { agent, servers: Object.entries(servers).map(([name, entry]) => parse(name, entry)), problem: null, readAt: 1 };
}

function profile(over: { agent?: "claude" | "codex"; inheritDefaults?: boolean; selected?: unknown[]; nativeSources?: "pinned" | "all" } = {}) {
  return ResidentProfileRevisionSchema.parse({
    identity: { name: "MCP Bot" },
    persona: { personaId: "p" },
    execution: { agent: over.agent ?? "claude" },
    mcp: { inheritDefaults: over.inheritDefaults ?? true, selected: over.selected ?? [], ...(over.nativeSources ? { nativeSources: over.nativeSources } : {}) },
  });
}

async function resolve(settings: ReturnType<typeof profile>, globals: GlobalRead) {
  return launch.resolveResidentMcpSet(settings, {
    globals: async () => globals,
    custom: mcpStore.listResidentMcpServers,
    customSecrets: mcpStore.customSecretValues,
  });
}

test("a global server both inherited and selected appears once; inherit off keeps only the selection", async () => {
  const globals = globalsOf("claude", { github: { command: "gh-mcp", env: { T: "1" } }, other: { command: "o" } });
  const both = await resolve(profile({ selected: [{ source: "global", agent: "claude", name: "github" }] }), globals);
  assert.ok(both.ok && both.servers);
  assert.deepEqual(both.servers.map((server) => [server.source, server.name, server.launcher]), [["global", "github", true], ["global", "other", true]]);
  const only = await resolve(profile({ inheritDefaults: false, selected: [{ source: "global", agent: "claude", name: "github" }] }), globals);
  assert.ok(only.ok && only.servers);
  assert.deepEqual(only.servers.map((server) => server.name), ["github"]);
  const none = await resolve(profile({ inheritDefaults: false }), globals);
  assert.ok(none.ok && none.servers && none.servers.length === 0, "Mission's server only");
});

test("a custom server named like a global server refuses the launch, even when the global appeared after the save", async () => {
  const view = create({ name: "linear", harnesses: ["claude"], transport: { type: "stdio", command: "l" } });
  const settings = profile({ inheritDefaults: false, selected: [{ source: "custom", id: view.id }] });
  assert.ok((await resolve(settings, globalsOf("claude", {}))).ok);
  const later = await resolve(settings, globalsOf("claude", { Linear: { command: "native-linear" } }));
  assert.ok(!later.ok && /same name as Claude Code's global server/.test(later.error), JSON.stringify(later));
});

test("an inherited server residents cannot represent refuses the launch, naming the field", async () => {
  const globals = globalsOf("claude", { fine: { command: "f" }, helper: { type: "http", url: "https://x", headersHelper: "h" } });
  const result = await resolve(profile(), globals);
  assert.ok(!result.ok && /helper is inherited but residents cannot use it: it uses headersHelper/.test(result.error), JSON.stringify(result));
  const disabled = globalsOf("codex", { off: { command: "x", enabled: false } });
  const skipped = await resolve(profile({ agent: "codex" }), disabled);
  assert.ok(skipped.ok && skipped.servers?.length === 0, "a natively disabled server is not a default");
});

test("stored revisions missing a source mode keep the pinned set", () => {
  assert.equal(profile().mcp.nativeSources, "pinned");
  assert.equal(profile().mcp.disableClaudeAiConnectors, undefined, "legacy profiles do not opt out");
  const stored = ResidentProfileRevisionSchema.parse({
    identity: { name: "Older" }, persona: { personaId: "p" }, mcp: { inheritDefaults: false, selected: [] },
  });
  assert.equal(stored.mcp.nativeSources, "pinned");
  assert.throws(() => ResidentProfileRevisionSchema.parse({ identity: { name: "Bad" }, persona: { personaId: "p" }, mcp: { nativeSources: "some" } }));
});

test("importing all native sources snapshots only the custom servers: global servers load natively and never refuse the launch", async () => {
  const linear = create({ name: "linear", harnesses: ["claude"], transport: { type: "stdio", command: "l", env: [{ name: "K", secret: true, value: "custom-value" }] } });
  const globals = globalsOf("claude", {
    github: { command: "gh-mcp", env: { T: "1" } },
    // Pinned, an inherited server residents cannot carry refuses the launch; natively it is Claude Code's.
    helper: { type: "http", url: "https://x", headersHelper: "h" },
  });
  let reads = 0;
  const settle = (settings: ReturnType<typeof profile>) => launch.resolveResidentMcpSet(settings, {
    globals: async () => { reads += 1; return globals; },
    custom: mcpStore.listResidentMcpServers,
    customSecrets: mcpStore.customSecretValues,
  });
  const pinned = await settle(profile({ selected: [{ source: "custom", id: linear.id }] }));
  assert.ok(!pinned.ok && /helper is inherited but residents cannot use it/.test(pinned.error), JSON.stringify(pinned));

  const all = await settle(profile({
    nativeSources: "all",
    selected: [{ source: "global", agent: "claude", name: "github" }, { source: "custom", id: linear.id }],
  }));
  assert.ok(all.ok && all.servers, JSON.stringify(all));
  assert.deepEqual(all.servers.map((server) => [server.source, server.name]), [["custom", "linear"]]);
  assert.equal(all.servers[0]!.secrets.get("env:K"), "custom-value", "a custom server's secret still rides the launcher");

  // Nothing but natively loaded servers: an empty snapshot, which keeps the run off the old
  // pre-snapshot path, and no global read at all.
  reads = 0;
  const bare = await settle(profile({ nativeSources: "all", inheritDefaults: false, selected: [{ source: "global", agent: "claude", name: "gone" }] }));
  assert.ok(bare.ok && bare.servers && bare.servers.length === 0, JSON.stringify(bare));
  assert.equal(reads, 0);

  // Both would load under one name, so the custom server's name is still checked.
  const clash = create({ name: "GitHub", harnesses: ["claude"], transport: { type: "stdio", command: "g" } });
  const refused = await settle(profile({ nativeSources: "all", selected: [{ source: "custom", id: clash.id }] }));
  assert.ok(!refused.ok && /same name as Claude Code's global server/.test(refused.error), JSON.stringify(refused));
});

test("Codex native launches snapshot custom servers without reading the global catalog", async () => {
  const custom = create({ name: "notes.custom", harnesses: ["codex"], transport: { type: "stdio", command: "notes" } });
  const resolved = await launch.resolveResidentMcpSet(profile({
    agent: "codex", nativeSources: "all", selected: [{ source: "custom", id: custom.id }],
  }), {
    globals: async () => assert.fail("Codex native mode checks for name collisions in the actual launch workspace"),
    custom: mcpStore.listResidentMcpServers,
    customSecrets: mcpStore.customSecretValues,
  });
  assert.ok(resolved.ok && resolved.servers);
  assert.deepEqual(resolved.servers.map((server) => [server.source, server.name]), [["custom", "notes.custom"]]);
  assert.equal(resolved.servers[0]?.launcher, true, "even secretless custom definitions stay out of native Codex's argv");
});

test("secrets under one field name stay bound to their own (source, name)", async () => {
  const custom = create({ name: "custom-api", harnesses: ["claude"], transport: { type: "stdio", command: "c", env: [{ name: "API_TOKEN", secret: true, value: "custom-value" }] } });
  const result = await resolve(
    profile({ selected: [{ source: "custom", id: custom.id }] }),
    globalsOf("claude", { "global-api": { command: "g", env: { API_TOKEN: "global-value" } } }),
  );
  assert.ok(result.ok && result.servers);
  const byName = new Map(result.servers.map((server) => [server.name, server]));
  assert.equal(byName.get("global-api")!.secrets.get("env:API_TOKEN"), "global-value");
  assert.equal(byName.get("custom-api")!.secrets.get("env:API_TOKEN"), "custom-value");
  const unset = create({ name: "unset", harnesses: ["claude"], transport: { type: "stdio", command: "u", env: [{ name: "K", secret: true }] } });
  const refused = await resolve(profile({ selected: [{ source: "custom", id: unset.id }] }), globalsOf("claude", {}));
  assert.ok(!refused.ok && /no value for its secret K/.test(refused.error));
});

// A remote server Claude Code signs in to itself. Its stored OAuth login is keyed by the name and
// by `sha256(JSON.stringify({ type, url, headers: headers || {} }))`, measured on Claude Code
// 2.1.317, so only an entry with that name, type, URL as written and empty headers finds it.
const LOGIN_SERVERS = {
  login: { type: "http", url: "https://mcp.example.com" },
  "login-sse": { type: "sse", url: "https://events.example.com/sse", timeout: 9000 },
  headed: { type: "http", url: "https://mcp.example.com/headed", headers: { "X-Api-Key": SECRET } },
  queried: { type: "http", url: `https://mcp.example.com/q?key=${SECRET}` },
  userinfo: { type: "http", url: "https://user:pw@mcp.example.com/u" },
  // A login travels only over https or plain http to this machine, and a fragment is never copied.
  plaintext: { type: "http", url: "http://mcp.example.com/plain" },
  "plaintext-sse": { type: "sse", url: "http://events.example.com/plainsse" },
  fragment: { type: "http", url: `https://mcp.example.com/f#access_token=${SECRET}` },
  loopback: { type: "http", url: "http://127.0.0.1:8123/mcp" },
  // A server that authenticates by URL: the path is the credential, so the URL is never exposed.
  "path-key": { type: "sse", url: `https://actions.example.com/mcp/${SECRET}/sse` },
  "path-uuid": { type: "http", url: "https://mcp.example.com/server/3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d/mcp" },
  local: { command: "local-mcp" },
};

test("only a Claude remote server with no header, query, fragment or key-shaped path, over https or loopback http, may use Claude Code's own login, with its URL as written", () => {
  const read = globalsOf("claude", LOGIN_SERVERS);
  const byName = new Map(read.servers.map((server) => [server.summary.name, server]));
  assert.deepEqual(
    read.servers.map((server) => [server.summary.name, server.harnessLogin]),
    [["login", true], ["login-sse", true], ["headed", false], ["queried", false], ["userinfo", false], ["plaintext", false], ["plaintext-sse", false], ["fragment", false], ["loopback", true], ["path-key", false], ["path-uuid", false], ["local", false]],
  );
  const loopback = byName.get("loopback")!.transport;
  assert.ok(loopback?.type === "http" && loopback.url === "http://127.0.0.1:8123/mcp", "plain http to this machine may carry the login");
  // On the launcher, the fragment is dropped: it never reaches a stored or rendered URL.
  const fragment = byName.get("fragment")!.transport;
  assert.ok(fragment?.type === "http" && fragment.url === "https://mcp.example.com/f" && !JSON.stringify(fragment).includes(SECRET));
  // Not `https://mcp.example.com/`, which keys a different, empty login.
  assert.deepEqual(byName.get("login")!.transport, { type: "http", url: "https://mcp.example.com", headers: {}, secretHeaders: [], secretQuery: [] });
  assert.equal(byName.get("login")!.secrets.size, 0);
  assert.deepEqual(byName.get("login-sse")!.transport, { type: "sse", url: "https://events.example.com/sse", headers: {}, secretHeaders: [], secretQuery: [] });
  // A server with a private part keeps its normalized, query-less URL for the launcher.
  const queried = byName.get("queried")!.transport;
  assert.ok(queried?.type === "http" && queried.url === "https://mcp.example.com/q" && !queried.url.includes(SECRET));
  // Unavailable is never a login server, and Codex never offers one.
  assert.equal(globalsOf("claude", { helper: { type: "http", url: "https://x", headersHelper: "h" } }).servers[0]!.harnessLogin, false);
  assert.ok(globalsOf("codex", { remote: { url: "https://mcp.example.com" } }).servers.every((server) => !server.harnessLogin));
});

test("a URL whose path is shaped like a key is a credential; ordinary MCP endpoint paths are not", () => {
  const { credentialShapedPath } = sharedMcp;
  for (const url of [
    "https://mcp.vercel.com", "https://mcp.linear.app/sse", "https://mcp.atlassian.com/v1/sse", "https://mcp.notion.com/mcp",
    "https://api.githubcopilot.com/mcp/", "https://gmailmcp.googleapis.com/mcp/v1", "https://mcp.example.com/api/mcp-server",
  ]) assert.equal(credentialShapedPath(new URL(url)), false, url);
  for (const url of [
    `https://actions.example.com/mcp/${SECRET}/sse`, "https://h.example.com/mcp/ghp_abc/sse", "https://h.example.com/xoxb-1-2/mcp",
    "https://mcp.example.com/server/3f2b8c1e-9a4d-4e7b-8c21-5d6f7a8b9c0d/mcp", "https://h.example.com/u/a1B2c3D4e5F6g7H8i9/mcp",
    `https://h.example.com/${"x".repeat(32)}`, "https://h.example.com/%E0%A4%A/mcp",
    // A credential-named assignment, however short its value and with no digit in it.
    "https://h.example.com/token=shortsecret/mcp", "https://h.example.com/mcp/API_KEY:abc", "https://h.example.com/mcp;access_token=abc/sse",
    // Behind an encoded separator, which decodes inside one segment.
    "https://h.example.com/foo:bar%2Ftoken=abc/mcp", "https://h.example.com/x%2Fsk-abc/mcp", "https://h.example.com/a%3Bapi_key=abc",
  ]) assert.equal(credentialShapedPath(new URL(url)), true, url);
  // An assignment whose name is not a credential's is not, by itself, a key.
  assert.equal(credentialShapedPath(new URL("https://h.example.com/mcp;version=2/sse")), false);
});

test("an inherited or selected Claude login server goes to Claude directly; every other global server keeps the launcher", async () => {
  const globals = globalsOf("claude", LOGIN_SERVERS);
  // [name, goes to Claude directly]. Every global row keeps `launcher: true`; `harnessLogin` marks the direct ones.
  const expected = [
    ["login", true], ["login-sse", true], ["headed", false], ["queried", false], ["userinfo", false],
    ["plaintext", false], ["plaintext-sse", false], ["fragment", false], ["loopback", true], ["path-key", false], ["path-uuid", false], ["local", false],
  ];
  const direct = (server: Resolved) => [server.name, server.harnessLogin === true];
  const inherited = await resolve(profile(), globals);
  assert.ok(inherited.ok && inherited.servers);
  assert.deepEqual(inherited.servers.map(direct), expected);
  assert.ok(inherited.servers.every((server) => server.launcher), "every global row keeps launcher: true");
  const selected = await resolve(profile({
    inheritDefaults: false,
    selected: Object.keys(LOGIN_SERVERS).map((name) => ({ source: "global", agent: "claude", name })),
  }), globals);
  assert.ok(selected.ok && selected.servers);
  assert.deepEqual(selected.servers.map(direct), expected, "selected behaves as inherited");
  assert.deepEqual(
    inherited.servers.map(({ secrets: _secrets, ...server }) => server),
    selected.servers.map(({ secrets: _secrets, ...server }) => server),
  );

  // Through the snapshot to the entries: the login servers as configured, every other one a launcher.
  const runId = crypto.randomUUID();
  seedRun(runId, inherited.servers);
  const entries = launch.residentMcpLaunchForRun(runId)!.forStart();
  assert.deepEqual(entries[0], { name: "login", options: {}, shape: "http", transport: "http", url: "https://mcp.example.com", headers: {} });
  assert.deepEqual(entries[1], { name: "login-sse", options: { claude: { timeoutMs: 9000 } }, shape: "http", transport: "sse", url: "https://events.example.com/sse", headers: {} });
  assert.deepEqual(entries.slice(2).map((entry) => [entry.name, entry.shape]), [
    ["headed", "launcher"], ["queried", "launcher"], ["userinfo", "launcher"], ["plaintext", "launcher"], ["plaintext-sse", "launcher"], ["fragment", "launcher"],
    ["loopback", "http"], ["path-key", "launcher"], ["path-uuid", "launcher"], ["local", "launcher"],
  ]);
  const rendered = JSON.stringify(entries);
  assert.ok(
    !rendered.includes(SECRET) && !rendered.includes("/headed") && !rendered.includes("/plain") && !rendered.includes("/plainsse") && !rendered.includes("/f#") && !rendered.includes("3f2b8c1e") && !rendered.includes("local-mcp"),
    "a launcher server's definition stays daemon-private: no plain-http login URL, no fragment",
  );
  assert.deepEqual(JSON.stringify(launch.residentMcpLaunchForRun(runId)!.preview().slice(0, 2)), JSON.stringify(entries.slice(0, 2)), "the preview renders them the same");

  // Rollback safety: the stored row still says `launcher: true`, so a reader that predates
  // `harnessLogin` - which decides on `launcher` alone - starts it through the launcher, as before
  // this change, and never renders the SSE server as HTTP. Without the field, this reader does too.
  const row = JSON.parse((openDb().prepare("SELECT definition_json FROM resident_run_mcp_servers WHERE run_id = ? AND name = 'login-sse'").get(runId) as { definition_json: string }).definition_json);
  assert.equal(row.launcher, true);
  assert.equal(row.harnessLogin, true);
  const { harnessLogin: _field, ...older } = row;
  openDb().prepare("UPDATE resident_run_mcp_servers SET definition_json = ? WHERE run_id = ? AND name = 'login-sse'").run(JSON.stringify(older), runId);
  assert.equal(launch.residentMcpLaunchForRun(runId)!.preview()[1]!.shape, "launcher");
});

// ---- the snapshot, the entries and the tickets ----

function seedRun(runId: string, servers: Resolved[]): void {
  openDb().prepare(
    `INSERT INTO resident_runs (id, profile_id, profile_revision, task_id, launch_request_id, launch_input,
       launch_state, persona_snapshot, created_at) VALUES (?, 'p', 1, ?, ?, '{}', 'launched', '{}', 1)`,
  ).run(runId, `task-${runId}`, `req-${runId}`);
  mcpStore.writeRunMcpSnapshot(runId, servers, 1);
}

/**
 * A launcher entry's argv for the test runtime: the entry's own runtime flags, then the launcher
 * from source through tsx in place of the built bundle, then the entry's script arguments.
 */
function launcherArgv(entry: { args: string[] }): string[] {
  const flags = launch.RESIDENT_MCP_LAUNCHER_RUNTIME_FLAGS.length;
  return [...entry.args.slice(0, flags), "--import", "tsx", join(process.cwd(), "src/server/residents/mcp-launcher.ts"), ...entry.args.slice(flags + 1)];
}

const GLOBAL_SERVER: Resolved = {
  source: "global", name: "foo.bar",
  transport: { type: "stdio", command: "/opt/private/bin/server", args: ["--root", "/srv/global-only-root"], env: {}, secretEnv: ["TOKEN"], cwd: "/srv" },
  launcher: true, options: { codex: { startupTimeoutSec: 5 } }, secrets: new Map([["env:TOKEN", SECRET]]),
};
const PLAIN_SERVER: Resolved = {
  source: "custom", name: "plain",
  transport: { type: "stdio", command: "plain-mcp", args: ["--x"], env: { MODE: "fast" }, secretEnv: [], cwd: null },
  launcher: false, options: {}, secrets: new Map(),
};
const HTTP_SERVER: Resolved = {
  source: "custom", name: "web",
  transport: { type: "http", url: "https://web.example.com/mcp", headers: { Accept: "x" }, secretHeaders: ["X-Key"], secretQuery: ["key"] },
  launcher: true, options: {}, secrets: new Map([["header:X-Key", `h-${SECRET}`], ["query:key", `q-${SECRET}`]]),
};

test("entries carry no secret: global and secret-bearing servers are launcher entries naming only identifiers", () => {
  const runId = crypto.randomUUID();
  seedRun(runId, [GLOBAL_SERVER, PLAIN_SERVER, HTTP_SERVER]);
  const resident = launch.residentMcpLaunchForRun(runId);
  assert.ok(resident);
  assert.deepEqual(resident.names, ["foo.bar", "plain", "web"]);
  const entries = resident.forStart();
  assert.deepEqual(entries[1], { name: "plain", options: {}, shape: "stdio", command: "plain-mcp", args: ["--x"], env: { MODE: "fast" } });
  for (const entry of [entries[0]!, entries[2]!]) {
    assert.equal(entry.shape, "launcher");
    if (entry.shape !== "launcher") continue;
    const flags = launch.RESIDENT_MCP_LAUNCHER_RUNTIME_FLAGS;
    assert.deepEqual(entry.args.slice(0, flags.length), ["--use-system-ca"], "the runtime trusts the system certificate store, ahead of the script");
    const script = entry.args.slice(flags.length);
    assert.deepEqual(script.filter((_, at) => at % 2 === 1), ["--run", "--server", "--credential"], "only identifiers ride the arguments");
    assert.deepEqual(script.slice(1, 5), ["--run", runId, "--server", entry.name]);
  }
  const rendered = JSON.stringify(entries);
  assert.ok(!rendered.includes(SECRET), "no secret value in any entry");
  assert.ok(!rendered.includes("/opt/private/bin/server") && !rendered.includes("global-only-root"), "a global server's definition stays daemon-private");
  // The credential file: owner-only, holding the ticket and its expiry.
  const credential = entries[0]!.shape === "launcher" ? entries[0]!.args.at(-1)! : "";
  assert.equal(statSync(credential).mode & 0o777, 0o600);
  const file = JSON.parse(readFileSync(credential, "utf8")) as { ticket: string; expiresAt: number; redeemUrl: string };
  assert.match(file.redeemUrl, /\/api\/residents\/mcp\/redeem$/);
  assert.ok(file.expiresAt - Date.now() <= launch.RESIDENT_MCP_TICKET_TTL_MS);
  // Each start mints its own tickets.
  const again = resident.forStart();
  assert.notEqual(again[0]!.shape === "launcher" && again[0]!.args.at(-1), credential);
});

test("prepared launcher paths stay empty through slow preflight and receive fresh, single-use tickets", (t) => {
  const runId = crypto.randomUUID();
  seedRun(runId, [HTTP_SERVER]);
  t.mock.timers.enable({ apis: ["Date"] });
  const resident = launch.residentMcpLaunchForRun(runId, "all")!;
  const start = resident.prepareStart();
  const entry = start.entries[0]!;
  assert.equal(entry.shape, "launcher");
  const path = entry.args.at(-1)!;
  assert.equal(existsSync(path), false);
  t.mock.timers.tick(launch.RESIDENT_MCP_TICKET_TTL_MS + 1);
  start.issue();
  const { ticket, expiresAt } = JSON.parse(readFileSync(path, "utf8")) as { ticket: string; expiresAt: number };
  assert.equal(expiresAt, Date.now() + launch.RESIDENT_MCP_TICKET_TTL_MS);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(() => start.issue(), /already issued/);
  const request = { ticket, runId, server: "web" };
  assert.equal(launch.redeemResidentMcpTicket(request).ok, true);
  assert.equal(launch.redeemResidentMcpTicket(request).ok, false);

  const retry = resident.prepareStart();
  const retryEntry = retry.entries[0]!;
  assert.equal(retryEntry.shape, "launcher");
  const retryPath = retryEntry.args.at(-1)!;
  assert.notEqual(retryPath, path);
  retry.issue();
  const retryTicket = (JSON.parse(readFileSync(retryPath, "utf8")) as { ticket: string }).ticket;
  retry.revoke();
  assert.equal(existsSync(retryPath), false);
  assert.equal(launch.redeemResidentMcpTicket({ ...request, ticket: retryTicket }).ok, false);
});

test("a ticket is redeemed once, by its own server, before it expires, for that server's definition alone", () => {
  const runId = crypto.randomUUID();
  seedRun(runId, [GLOBAL_SERVER, HTTP_SERVER]);
  const entries = launch.residentMcpLaunchForRun(runId)!.forStart();
  const ticketOf = (index: number) => {
    const entry = entries[index]!;
    assert.equal(entry.shape, "launcher");
    const path = entry.shape === "launcher" ? entry.args.at(-1)! : "";
    return { path, ticket: (JSON.parse(readFileSync(path, "utf8")) as { ticket: string }).ticket };
  };
  const global = ticketOf(0);
  const http = ticketOf(1);
  assert.deepEqual(launch.redeemResidentMcpTicket({ ticket: global.ticket, runId, server: "web" }), { ok: false, status: 403, error: "this launch ticket belongs to another server" });
  assert.equal(existsSync(global.path), false, "a presented ticket is spent and its file removed");
  assert.deepEqual(launch.redeemResidentMcpTicket({ ticket: global.ticket, runId, server: "foo.bar" }), { ok: false, status: 403, error: "this launch ticket is unknown or already spent" });
  const expired = launch.redeemResidentMcpTicket({ ticket: http.ticket, runId, server: "web" }, Date.now() + launch.RESIDENT_MCP_TICKET_TTL_MS + 1);
  assert.deepEqual(expired, { ok: false, status: 403, error: "this launch ticket has expired" });
  const fresh = launch.residentMcpLaunchForRun(runId)!.forStart();
  const read = (index: number) => (JSON.parse(readFileSync(fresh[index]!.shape === "launcher" ? fresh[index]!.args.at(-1)! : "", "utf8")) as { ticket: string }).ticket;
  const stdio = launch.redeemResidentMcpTicket({ ticket: read(0), runId, server: "foo.bar" });
  assert.deepEqual(stdio, { ok: true, definition: { transport: "stdio", command: "/opt/private/bin/server", args: ["--root", "/srv/global-only-root"], env: { TOKEN: SECRET }, cwd: "/srv" } });
  const web = launch.redeemResidentMcpTicket({ ticket: read(1), runId, server: "web" });
  assert.ok(web.ok && web.definition.transport === "http");
  if (web.definition.transport === "http") {
    assert.equal(web.definition.url, `https://web.example.com/mcp?key=q-${SECRET}`);
    assert.deepEqual(web.definition.headers, { Accept: "x", "X-Key": `h-${SECRET}` });
  }
  // A run that ended starts nothing.
  const late = launch.residentMcpLaunchForRun(runId)!.forStart();
  openDb().prepare("UPDATE resident_runs SET ended_at = 2 WHERE id = ?").run(runId);
  const ended = launch.redeemResidentMcpTicket({ ticket: (JSON.parse(readFileSync(late[0]!.shape === "launcher" ? late[0]!.args.at(-1)! : "", "utf8")) as { ticket: string }).ticket, runId, server: "foo.bar" });
  assert.deepEqual(ended, { ok: false, status: 409, error: "this resident run has ended" });
});

test("a snapshot that lost a secret refuses to start that server rather than start it without", () => {
  const runId = crypto.randomUUID();
  seedRun(runId, [GLOBAL_SERVER]);
  openDb().prepare("DELETE FROM resident_run_mcp_secrets WHERE run_id = ?").run(runId);
  const entry = launch.residentMcpLaunchForRun(runId)!.forStart()[0]!;
  const ticket = (JSON.parse(readFileSync(entry.shape === "launcher" ? entry.args.at(-1)! : "", "utf8")) as { ticket: string }).ticket;
  const result = launch.redeemResidentMcpTicket({ ticket, runId, server: "foo.bar" });
  assert.ok(!result.ok && result.status === 409 && /no longer holds the secret TOKEN/.test(result.error));
});

test("editing, deleting or re-keying a custom server after launch never touches the run's snapshot", async () => {
  const view = create({ name: "api", harnesses: ["claude"], transport: { type: "stdio", command: "api-v1", env: [{ name: "K", secret: true, value: "v1" }] } });
  const resolved = await resolve(profile({ inheritDefaults: false, selected: [{ source: "custom", id: view.id }] }), globalsOf("claude", {}));
  assert.ok(resolved.ok && resolved.servers);
  const runId = crypto.randomUUID();
  seedRun(runId, resolved.servers);
  mcpStore.updateResidentMcpServer(view.id, {
    ...(CreateResidentMcpServerSchema.parse({ name: "api", harnesses: ["claude"], transport: { type: "stdio", command: "api-v2", env: [{ name: "K", secret: true, value: "v2" }] } }) as CreateInput),
    expectedRevision: 1,
  }, { at: 2, globals: NO_GLOBALS });
  mcpStore.deleteResidentMcpServer(view.id, 2);
  const entry = launch.residentMcpLaunchForRun(runId)!.forStart()[0]!;
  const ticket = (JSON.parse(readFileSync(entry.shape === "launcher" ? entry.args.at(-1)! : "", "utf8")) as { ticket: string }).ticket;
  assert.deepEqual(launch.redeemResidentMcpTicket({ ticket, runId, server: "api" }), {
    ok: true,
    definition: { transport: "stdio", command: "api-v1", args: [], env: { K: "v1" }, cwd: null },
  });
});

test("a database recovery point is scrubbed of every write-only secret", () => {
  create({ name: "scrub", harnesses: ["claude"], transport: { type: "stdio", command: "s", env: [{ name: "K", secret: true, value: SECRET }] } });
  seedRun(crypto.randomUUID(), [GLOBAL_SERVER]);
  const copy = join(home, `copy-${Date.now()}.sqlite3`);
  openDb().prepare("VACUUM INTO ?").run(copy);
  assert.ok(readFileSync(copy).includes(SECRET), "the raw copy holds it before the scrub");
  scrubWriteOnlySecrets(copy);
  assert.ok(!readFileSync(copy).includes(SECRET), "no byte of it survives, free pages included");
});

test("a recovery point redacts a global server's private definition, and a run restored from it refuses that server", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  // A credential in a form the argument guard does not recognize: only redaction protects it.
  const sentinel = `opaque-credential-${crypto.randomUUID()}`;
  const runId = crypto.randomUUID();
  seedRun(runId, [
    { ...GLOBAL_SERVER, name: "private-global", transport: { type: "stdio", command: "/opt/private/bin/opaque-server", args: ["--connect", sentinel], env: {}, secretEnv: [], cwd: null }, secrets: new Map() },
    PLAIN_SERVER,
  ]);
  const copy = join(home, `redact-${Date.now()}.sqlite3`);
  openDb().prepare("VACUUM INTO ?").run(copy);
  assert.ok(readFileSync(copy).includes(sentinel), "the raw copy holds it before the scrub");
  scrubWriteOnlySecrets(copy);
  const bytes = readFileSync(copy);
  assert.ok(!bytes.includes(sentinel) && !bytes.includes("opaque-server"), "neither the argument nor the command survives, free pages included");
  const restored = new DatabaseSync(copy);
  const rows = restored.prepare("SELECT source, name, definition_json FROM resident_run_mcp_servers WHERE run_id = ? ORDER BY position").all(runId) as Array<{ source: string; name: string; definition_json: string }>;
  restored.close();
  assert.deepEqual(rows.map((row) => [row.source, row.name, JSON.parse(row.definition_json).transport.type]), [["global", "private-global", "redacted"], ["custom", "plain", "stdio"]], "the rows stay, a custom server's non-secret definition is kept");
  // Restore that row into a live run: the server is not started without its definition.
  openDb().prepare("UPDATE resident_run_mcp_servers SET definition_json = ? WHERE run_id = ? AND name = ?").run(rows[0]!.definition_json, runId, "private-global");
  const entries = launch.residentMcpLaunchForRun(runId)!.forStart();
  assert.equal(entries[0]!.shape, "launcher", "a redacted server still renders only as a launcher entry");
  const ticket = (JSON.parse(readFileSync(entries[0]!.shape === "launcher" ? entries[0]!.args.at(-1)! : "", "utf8")) as { ticket: string }).ticket;
  const redeemed = launch.redeemResidentMcpTicket({ ticket, runId, server: "private-global" });
  assert.ok(!redeemed.ok && redeemed.status === 409 && /launch the resident again/.test(redeemed.error));
});

test("a recovery point redacts a Claude login server's definition too, and a run restored from it still refuses that server", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const resolved = await resolve(profile(), globalsOf("claude", { login: LOGIN_SERVERS.login }));
  assert.ok(resolved.ok && resolved.servers?.[0]?.harnessLogin === true);
  const runId = crypto.randomUUID();
  seedRun(runId, resolved.servers);
  const copy = join(home, `redact-login-${Date.now()}.sqlite3`);
  openDb().prepare("VACUUM INTO ?").run(copy);
  scrubWriteOnlySecrets(copy);
  assert.ok(!readFileSync(copy).includes("mcp.example.com"), "the URL does not survive, free pages included");
  const restored = new DatabaseSync(copy);
  const row = restored.prepare("SELECT definition_json FROM resident_run_mcp_servers WHERE run_id = ?").get(runId) as { definition_json: string };
  restored.close();
  assert.deepEqual(JSON.parse(row.definition_json).transport, { type: "redacted" });
  openDb().prepare("UPDATE resident_run_mcp_servers SET definition_json = ? WHERE run_id = ?").run(row.definition_json, runId);
  // Never an http entry without a URL: the launcher entry is refused on redemption.
  const [entry] = launch.residentMcpLaunchForRun(runId)!.forStart();
  assert.equal(entry!.shape, "launcher");
  const ticket = (JSON.parse(readFileSync(entry!.shape === "launcher" ? entry!.args.at(-1)! : "", "utf8")) as { ticket: string }).ticket;
  const redeemed = launch.redeemResidentMcpTicket({ ticket, runId, server: "login" });
  assert.ok(!redeemed.ok && redeemed.status === 409 && /restored from a backup; launch the resident again/.test(redeemed.error));
});

// ---- through the manager ----

const PERSONA: Persona = {
  id: "persona-mcp", name: "MCP Persona", normalizedName: "mcp persona", description: "", guidanceMarkdown: "You use tools.",
  runner: null, model: null, effort: null, revision: 1, archivedAt: null, createdAt: 0, updatedAt: 0, provenance: null, builtin: false,
};

function manager(reader: GlobalReader) {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  (tasks as unknown as { dispatcher: { dispatch(id: string): Promise<void> } }).dispatcher = {
    async dispatch(id) {
      const task = registry.getTask(id)!;
      upsertSdkSession({
        id: `sdk-${id}`, agent: task.agent, agentSessionId: null, cwd: `/worktrees/${id}`, taskId: id,
        model: task.model, effort: task.effort, permissionMode: null, status: "starting", turnInProgress: true,
      });
      registry.upsertTask({ ...task, status: "running", sessionId: `sdk-${id}` });
    },
  };
  const residents = new ResidentManager({
    registry,
    createTask: (input, internal) => tasks.create(input, internal, RESIDENT_LAUNCH_TASK_CREATE),
    persona: (id) => (id === PERSONA.id ? PERSONA : null),
    resolveRepoRoot: async (path) => ({ ok: true as const, repoRoot: path }),
    mcpCatalog: new catalog.ResidentMcpCatalogCache(reader),
  });
  residents.start();
  managers.push(residents);
  return { registry, residents };
}

test("a launch snapshots its set once, the composer reads it back, and the run's end removes it", async () => {
  let globals: Record<string, unknown> = { github: { command: "gh", env: { T: SECRET } } };
  const { registry, residents } = manager(async (agent) => globalsOf(agent, globals));
  const created = residents.createProfile(ResidentProfileRevisionSchema.parse({ identity: { name: "Snap" }, persona: { personaId: PERSONA.id } }));
  assert.ok(created.ok);
  const outcome = await residents.launch(created.profile.id, { repoRoot: null, requestId: "mcp-snapshot" });
  if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));
  const task = registry.getTask(outcome.result.taskId)!;
  // A global server added after launch never joins the run.
  globals = { ...globals, added: { command: "new" } };
  assert.deepEqual(residents.mcpLaunchForTask(task)?.names, ["github"]);
  assert.ok(!JSON.stringify(outcome.result).includes(SECRET), "the launch answer carries no snapshot");
  const runId = outcome.result.run.id;
  launch.residentMcpLaunchForRun(runId)!.forStart();
  assert.ok(existsSync(launch.residentMcpRunDir(runId)));
  registry.upsertTask({ ...task, status: "done" });
  openDb().prepare("UPDATE sdk_sessions SET status = 'exited' WHERE task_id = ?").run(task.id);
  await residents.reconcileRunEnds();
  assert.equal(mcpStore.runMcpSnapshot(runId)?.length, 0, "rows removed; the marker keeps it off native MCP");
  assert.equal(existsSync(launch.residentMcpRunDir(runId)), false);
});

test("a launch whose set cannot be pinned fails with the reason and starts nothing", async () => {
  const { residents } = manager(async (agent) => globalsOf(agent, { helper: { type: "http", url: "https://x", headersHelper: "h" } }));
  const created = residents.createProfile(ResidentProfileRevisionSchema.parse({ identity: { name: "Refused" }, persona: { personaId: PERSONA.id } }));
  assert.ok(created.ok);
  const outcome = await residents.launch(created.profile.id, { repoRoot: null, requestId: "mcp-refused" });
  if (!("result" in outcome) || outcome.result.state !== "failed") assert.fail(JSON.stringify(outcome));
  assert.match(outcome.result.error, /helper is inherited but residents cannot use it/);
  assert.equal(mcpStore.runMcpSnapshot(outcome.result.run.id), null, "no snapshot, no secret bound");
});

test("a profile cannot save a selection another harness owns or a custom server that does not apply", () => {
  const { residents } = manager(catalog.noGlobalMcp);
  const codexOnly = create({ name: "codex-only", harnesses: ["codex"], transport: { type: "stdio", command: "c" } });
  const mismatch = residents.createProfile(ResidentProfileRevisionSchema.parse({
    identity: { name: "Mismatch" }, persona: { personaId: PERSONA.id },
    mcp: { selected: [{ source: "global", agent: "codex", name: "fs" }] },
  }));
  assert.ok(!mismatch.ok && /Codex's, but this profile runs Claude Code/.test(mismatch.error));
  const notApplicable = residents.createProfile(ResidentProfileRevisionSchema.parse({
    identity: { name: "Wrong harness" }, persona: { personaId: PERSONA.id },
    mcp: { selected: [{ source: "custom", id: codexOnly.id }] },
  }));
  assert.ok(!notApplicable.ok && /does not apply to Claude Code/.test(notApplicable.error));
});

test("Claude and Codex profiles can use all native sources", async () => {
  const { registry, residents } = manager(async (agent) => globalsOf(agent, { github: { command: "gh" }, helper: { type: "http", url: "https://x", headersHelper: "h" } }));
  const created = residents.createProfile(ResidentProfileRevisionSchema.parse({
    identity: { name: "All Sources" }, persona: { personaId: PERSONA.id }, mcp: { nativeSources: "all" },
  }));
  assert.ok(created.ok, JSON.stringify(created));
  const outcome = await residents.launch(created.profile.id, { repoRoot: null, requestId: "mcp-all-sources" });
  if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));
  const resident = residents.mcpLaunchForTask(registry.getTask(outcome.result.taskId)!);
  assert.equal(resident?.nativeSources, "all");
  assert.deepEqual(resident?.names, [], "Mission's server only: the harness loads its own");
  assert.equal(mcpStore.runMcpSnapshot(outcome.result.run.id)?.length, 0, "a real, empty snapshot");

  const codex = residents.createProfile(ResidentProfileRevisionSchema.parse({
    identity: { name: "Codex All" }, persona: { personaId: PERSONA.id }, execution: { agent: "codex" }, mcp: { nativeSources: "all" },
    // No spend cap, so the MCP check is the one that answers.
    loop: { spendCapUsd: null },
  }));
  assert.ok(codex.ok, JSON.stringify(codex));
});

test("a Gemini profile is refused while gemini-integration is off and saves once it is on", async () => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { GEMINI_INTEGRATION_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const setFlag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled });
  const { residents } = manager(catalog.noGlobalMcp);
  const gemini = () => residents.createProfile(ResidentProfileRevisionSchema.parse({
    identity: { name: "Gemini Preview" }, persona: { personaId: PERSONA.id }, execution: { agent: "gemini" },
    loop: { spendCapUsd: null },
  }));
  try {
    setFlag(false);
    const refused = gemini();
    assert.ok(!refused.ok && /gemini-integration/.test(refused.error), JSON.stringify(refused));
    setFlag(true);
    const saved = gemini();
    assert.ok(saved.ok, JSON.stringify(saved));
  } finally {
    setFlag(false);
  }
});

test("a Gemini resident with MCP defaults launches through ResidentManager when ~/.gemini/config/mcp_config.json is empty", async () => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { GEMINI_INTEGRATION_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const setFlag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled });
  const fixtureHome = mkdtempSync(join(home, "gemini-home-"));
  const configDir = join(fixtureHome, ".gemini", "config");
  const configPath = join(configDir, "mcp_config.json");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath, "");

  const previousHome = process.env.HOME;
  process.env.HOME = fixtureHome;
  setFlag(true);
  try {
    const { registry, residents } = manager((agent) =>
      agent === "gemini" ? catalog.readGlobalMcp(agent) : catalog.noGlobalMcp(agent),
    );
    const created = residents.createProfile(ResidentProfileRevisionSchema.parse({
      identity: { name: "Gemini Empty MCP" },
      persona: { personaId: PERSONA.id },
      execution: { agent: "gemini" },
      mcp: { nativeSources: "pinned", inheritDefaults: true, selected: [] },
      loop: { spendCapUsd: null },
    }));
    assert.ok(created.ok, JSON.stringify(created));

    // Empty 0-byte mcp_config.json: launch succeeds and catalog reports no problem.
    const launched = await residents.launch(created.profile.id, { repoRoot: null, requestId: "gemini-empty-mcp" });
    if (!("result" in launched) || launched.result.state !== "launched") assert.fail(JSON.stringify(launched));
    const task = registry.getTask(launched.result.taskId)!;
    assert.equal(residents.mcpLaunchForTask(task)?.nativeSources, "pinned");
    assert.deepEqual(residents.mcpLaunchForTask(task)?.names, []);
    assert.deepEqual(mcpStore.runMcpSnapshot(launched.result.run.id), []);

    const refreshed = await residents.mcpServerCatalog(true);
    const geminiRow = refreshed.harnesses.find((row) => row.agent === "gemini");
    assert.equal(geminiRow?.problem, null);
    assert.deepEqual(geminiRow?.servers, []);

    // Comments-only mcp_config.json also launches cleanly.
    writeFileSync(configPath, "// no global servers configured\n");
    const commentsLaunched = await residents.launch(created.profile.id, { repoRoot: null, requestId: "gemini-comments-mcp" });
    if (!("result" in commentsLaunched) || commentsLaunched.result.state !== "launched") assert.fail(JSON.stringify(commentsLaunched));

    // Malformed mcp_config.json still fails the launch with the file path and reason.
    writeFileSync(configPath, "{ not json");
    const failed = await residents.launch(created.profile.id, { repoRoot: null, requestId: "gemini-malformed-mcp" });
    if (!("result" in failed) || failed.result.state !== "failed") assert.fail(JSON.stringify(failed));
    assert.equal(
      failed.result.error,
      `could not read Gemini (Antigravity)'s global MCP servers: ${configPath} is not valid JSON`,
    );
    assert.equal(mcpStore.runMcpSnapshot(failed.result.run.id), null);
  } finally {
    setFlag(false);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test("a running resident keeps its launch revision's source mode after the profile is edited back to pinned", async () => {
  const { registry, residents } = manager(async (agent) => globalsOf(agent, { github: { command: "gh" } }));
  const created = residents.createProfile(ResidentProfileRevisionSchema.parse({
    identity: { name: "Mode Keeper" }, persona: { personaId: PERSONA.id }, mcp: { nativeSources: "all", disableClaudeAiConnectors: true },
  }));
  assert.ok(created.ok, JSON.stringify(created));
  const launched = await residents.launch(created.profile.id, { repoRoot: null, requestId: "mcp-mode-keeper" });
  if (!("result" in launched) || launched.result.state !== "launched") assert.fail(JSON.stringify(launched));
  assert.equal(launched.result.run.profileRevision, 1);
  const task = registry.getTask(launched.result.taskId)!;
  assert.equal(residents.mcpLaunchForTask(task)?.nativeSources, "all");
  assert.equal(residents.mcpLaunchForTask(task)?.disableClaudeAiConnectors, true);

  // The operator edits the profile back to a pinned set while the resident runs.
  const revised = residents.updateProfile(created.profile.id, 1, {
    ...created.profile.settings,
    mcp: { ...created.profile.settings.mcp, nativeSources: "pinned", disableClaudeAiConnectors: false },
  });
  assert.ok(revised.ok && revised.profile.revision === 2, JSON.stringify(revised));
  assert.equal(revised.profile.settings.mcp.nativeSources, "pinned");

  // After the edit, the running resident's launch options - what `mcpLaunchForTask` gives every
  // start and resume - still come from revision 1, its pin: all native sources, Mission's server
  // only, never the edited setting.
  const next = residents.mcpLaunchForTask(task);
  assert.equal(next?.nativeSources, "all");
  assert.equal(next?.disableClaudeAiConnectors, true, "resume reads the original revision, not the edited preference");
  assert.deepEqual(next?.names, []);

  // The edit reaches the next launch, which pins revision 2 and its inherited global server.
  const relaunched = await residents.launch(created.profile.id, { repoRoot: null, requestId: "mcp-mode-keeper-2" });
  if (!("result" in relaunched) || relaunched.result.state !== "launched") assert.fail(JSON.stringify(relaunched));
  assert.equal(relaunched.result.run.profileRevision, 2);
  const pinned = residents.mcpLaunchForTask(registry.getTask(relaunched.result.taskId)!);
  assert.equal(pinned?.nativeSources, "pinned");
  assert.equal(pinned?.disableClaudeAiConnectors, false);
  assert.deepEqual(pinned?.names, ["github"]);
  // And the first run still has not moved.
  assert.equal(residents.mcpLaunchForTask(task)?.nativeSources, "all");
});

test("a custom server's name is checked against global servers as they are now, not as cached", async () => {
  let globals: Record<string, unknown> = {};
  const { residents } = manager(async (agent) => globalsOf(agent, agent === "claude" ? globals : {}));
  await residents.mcpServerCatalog();
  globals = { linear: { command: "native-linear" } };
  await assert.rejects(
    residents.createMcpServer(CreateResidentMcpServerSchema.parse({ name: "linear", harnesses: ["claude"], transport: { type: "stdio", command: "l" } }) as CreateInput),
    /Claude Code already has a global MCP server named linear/,
  );
  const other = await residents.createMcpServer(CreateResidentMcpServerSchema.parse({ name: "other", harnesses: ["claude"], transport: { type: "stdio", command: "o" } }) as CreateInput);
  globals = { ...globals, renamed: { command: "native" } };
  await assert.rejects(
    residents.updateMcpServer(other.id, { ...(CreateResidentMcpServerSchema.parse({ name: "renamed", harnesses: ["claude"], transport: { type: "stdio", command: "o" } }) as CreateInput), expectedRevision: 1 }),
    /Claude Code already has a global MCP server named renamed/,
  );
});

test("a preview renders the same servers without minting a credential", () => {
  const runId = crypto.randomUUID();
  seedRun(runId, [GLOBAL_SERVER, PLAIN_SERVER]);
  const resident = launch.residentMcpLaunchForRun(runId)!;
  const preview = resident.preview();
  assert.deepEqual(preview.map((entry) => entry.name), ["foo.bar", "plain"]);
  assert.equal(preview[0]!.shape === "launcher" && preview[0]!.args.at(-1), "unissued");
  assert.equal(existsSync(join(launch.residentMcpRunDir(runId), "credentials")), false, "nothing written, nothing to expire");
});

test("a failed global read refuses a custom server's name check on the harnesses it applies to, and only those", async () => {
  const reads: string[] = [];
  const { residents } = manager(async (agent) => {
    reads.push(agent);
    return agent === "codex" ? { agent, servers: [], problem: "codex is not installed", readAt: 1 } : globalsOf(agent, {});
  });
  await assert.rejects(
    residents.createMcpServer(CreateResidentMcpServerSchema.parse({ name: "anything", harnesses: ["claude", "codex"], transport: { type: "stdio", command: "a" } }) as CreateInput),
    (error: Error & { status?: number }) => error.status === 503 && /could not read Codex's global MCP servers to check this name \(codex is not installed\); try again/.test(error.message),
  );
  assert.equal(mcpStore.residentMcpServerViews().length, 0, "nothing was saved");
  reads.length = 0;
  const claudeOnly = await residents.createMcpServer(CreateResidentMcpServerSchema.parse({ name: "claude-only", harnesses: ["claude"], transport: { type: "stdio", command: "a" } }) as CreateInput);
  assert.equal(claudeOnly.name, "claude-only", "a Codex read failure cannot block a server that does not apply to Codex");
  assert.deepEqual(reads, ["claude"], "only the applicable harness was read");
});

test("an MCP state scan that cannot read never stops workspace cleanup", async (t) => {
  const { registry, residents } = manager(catalog.noGlobalMcp);
  const created = residents.createProfile(ResidentProfileRevisionSchema.parse({ identity: { name: "Cleanup" }, persona: { personaId: PERSONA.id } }));
  assert.ok(created.ok);
  const outcome = await residents.launch(created.profile.id, { repoRoot: null, requestId: "mcp-cleanup-isolated" });
  if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));
  const workspace = outcome.result.run.workspaceDir!;
  assert.ok(existsSync(workspace));
  const task = registry.getTask(outcome.result.taskId)!;
  registry.upsertTask({ ...task, status: "done" });
  openDb().prepare("UPDATE sdk_sessions SET status = 'exited' WHERE task_id = ?").run(task.id);
  const db = openDb();
  const prepare = db.prepare.bind(db);
  const errors = t.mock.method(console, "error", () => {});
  const failing = t.mock.method(db, "prepare", (sql: string) => {
    if (/resident_run_mcp_servers UNION/.test(sql)) throw new Error("mcp store unreadable");
    return prepare(sql);
  });
  try {
    await residents.cleanupEndedWorkspaces();
    await residents.cleanupEndedWorkspaces();
  } finally {
    failing.mock.restore();
  }
  assert.equal(existsSync(workspace), false, "the workspace was removed despite the MCP scan failing");
  const reports = errors.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(reports.filter((message) => /scan finished runs for MCP state/.test(message)).length, 1, "reported once, naming the MCP scan");
  assert.equal(reports.filter((message) => /could not scan ended workspaces/.test(message)).length, 0);
});

test("a Claude global SSE server starts through the scoped launcher with its own secret header and query", async () => {
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:http");
  const listen = (server: import("node:http").Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  const header = `sse-header-${crypto.randomUUID()}`;
  const query = `sse-query-${crypto.randomUUID()}`;
  // A legacy SSE MCP server: GET opens the stream and names the message endpoint; each POST is
  // answered over that stream. Every request's secret header and query are recorded.
  const seen: Array<{ method: string; url: string; header: unknown }> = [];
  const open: { stream: import("node:http").ServerResponse | null } = { stream: null };
  const sse = createServer(async (req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", header: req.headers["x-api-key"] });
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      // The endpoint names the secret parameter itself, with a value of its own.
      res.write("event: endpoint\ndata: /messages?session=1&key=endpoint-value\n\n");
      open.stream = res;
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    res.writeHead(202).end();
    const msg = JSON.parse(raw) as { id?: number; params?: { protocolVersion?: string } };
    if (msg.id !== undefined) {
      open.stream?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2024-11-05", capabilities: {}, serverInfo: { name: "sse-fixture", version: "1" } } })}\n\n`);
    }
  });
  const ssePort = await listen(sse);
  // The global server exactly as Claude Code's configuration holds it, through the catalog,
  // the effective set and the snapshot.
  const dir = mkdtempSync(join(home, "claude-sse-"));
  writeFileSync(join(dir, ".claude.json"), JSON.stringify({ mcpServers: {
    "events": { type: "sse", url: `http://127.0.0.1:${ssePort}/sse?key=${query}`, headers: { "X-Api-Key": header } },
  } }));
  const read = catalog.readClaudeGlobalMcp(join(dir, ".claude.json"), {});
  assert.equal(read.servers[0]!.summary.unavailable, null);
  const resolved = await resolve(profile(), read);
  assert.ok(resolved.ok && resolved.servers);
  const runId = crypto.randomUUID();
  seedRun(runId, resolved.servers);
  const entry = launch.residentMcpLaunchForRun(runId)!.forStart()[0]!;
  assert.equal(entry.shape, "launcher");
  if (entry.shape !== "launcher") return;
  assert.ok(!JSON.stringify(entry).includes(header) && !JSON.stringify(entry).includes(query), "no secret in the entry");
  // The daemon's redemption route, answered by the production redemption.
  const daemon = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const redeemed = launch.redeemResidentMcpTicket(JSON.parse(raw));
    res.writeHead(redeemed.ok ? 200 : redeemed.status, { "content-type": "application/json" })
      .end(JSON.stringify(redeemed.ok ? { definition: redeemed.definition } : { error: redeemed.error }));
  });
  const daemonPort = await listen(daemon);
  const credential = entry.args.at(-1)!;
  const file = JSON.parse(readFileSync(credential, "utf8")) as { redeemUrl: string };
  writeFileSync(credential, JSON.stringify({ ...file, redeemUrl: `http://127.0.0.1:${daemonPort}/api/residents/mcp/redeem` }));
  try {
    const answer = await new Promise<{ id: number; result?: { serverInfo?: { name: string } } }>((resolveAnswer, reject) => {
      const child = spawn(process.execPath, launcherArgv(entry), {
        env: { PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let errText = "";
      const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error(`no answer: ${errText}`)); }, 15_000);
      child.stderr.on("data", (chunk) => { errText += chunk; });
      child.stdout.on("data", (chunk) => {
        out += chunk;
        const line = out.split("\n")[0];
        if (out.includes("\n")) {
          clearTimeout(timer);
          child.kill("SIGTERM");
          resolveAnswer(JSON.parse(line!));
        }
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
    });
    assert.equal(answer.id, 3);
    assert.equal(answer.result?.serverInfo?.name, "sse-fixture", "initialization succeeded over the SSE bridge");
    assert.equal(existsSync(credential), false);
    const get = seen.find((row) => row.method === "GET")!;
    assert.equal(get.header, header, "the event stream carried its secret header");
    assert.equal(get.url, `/sse?key=${query}`, "and its secret query value");
    const posts = seen.filter((row) => row.method === "POST");
    assert.ok(posts.length > 0 && posts.every((row) => row.header === header), "every message carried the header");
    assert.ok(posts.every((row) => new URL(row.url, "http://x").searchParams.getAll("key").join() === query && row.url.includes("session=1")), "and the configured secret query value, once, in place of the endpoint's own, beside its other parameters");
  } finally {
    open.stream?.end();
    sse.closeAllConnections();
    sse.close();
    daemon.close();
  }
});

// ---- the bridge behind a TLS-inspecting proxy ----

test("a failed forward names its cause's code, which is what tells a refused certificate from an unreachable host", async () => {
  const { bridgeFailure } = await import("../src/server/residents/mcp-launcher.ts");
  const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } });
  assert.equal(bridgeFailure(refused), "fetch failed (SELF_SIGNED_CERT_IN_CHAIN)");
  assert.equal(bridgeFailure(new Error("plain")), "plain");
});

test("a Claude global HTTPS server behind a private root connects through the scoped launcher only when that root is trusted", async (t) => {
  const { execFileSync, spawn } = await import("node:child_process");
  const { createServer } = await import("node:https");
  const { createServer: createHttpServer } = await import("node:http");
  // A server certificate whose root is in no bundled set, exactly like one a TLS-inspecting
  // proxy presents for every host.
  const certs = mkdtempSync(join(home, "proxy-root-"));
  const key = join(certs, "key.pem");
  const cert = join(certs, "root.pem");
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1",
      "-subj", "/CN=mission-proxy-root", "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:true"], { stdio: "ignore" });
  } catch (error) {
    // Only a missing binary skips. Any other failure - an unsupported flag, a version
    // difference - is a broken fixture, and would otherwise silently drop the one test that
    // proves the launcher trusts the system store.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    t.skip("openssl is not installed, so no fixture root can be minted");
    return;
  }
  const header = `https-header-${crypto.randomUUID()}`;
  const seen: unknown[] = [];
  const remote = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    seen.push(req.headers["authorization"]);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const msg = JSON.parse(raw || "{}") as { id?: number; params?: { protocolVersion?: string } };
    if (msg.id === undefined) { res.writeHead(202).end(); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { protocolVersion: msg.params?.protocolVersion ?? "2025-03-26", capabilities: {}, serverInfo: { name: "https-fixture", version: "1" } },
    }));
  });
  const listen = (server: import("node:http").Server) => new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as { port: number }).port)));
  const remotePort = await listen(remote);
  const daemon = createHttpServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const redeemed = launch.redeemResidentMcpTicket(JSON.parse(raw));
    res.writeHead(redeemed.ok ? 200 : redeemed.status, { "content-type": "application/json" })
      .end(JSON.stringify(redeemed.ok ? { definition: redeemed.definition } : { error: redeemed.error }));
  });
  const daemonPort = await listen(daemon);
  // The global server exactly as Claude Code's configuration holds it.
  const dir = mkdtempSync(join(home, "claude-https-"));
  writeFileSync(join(dir, ".claude.json"), JSON.stringify({ mcpServers: {
    room: { type: "http", url: `https://127.0.0.1:${remotePort}/api/mcp`, headers: { Authorization: header } },
  } }));
  const read = catalog.readClaudeGlobalMcp(join(dir, ".claude.json"), {});
  const resolved = await resolve(profile(), read);
  assert.ok(resolved.ok && resolved.servers);
  const runId = crypto.randomUUID();
  seedRun(runId, resolved.servers);
  /** One `initialize` through a freshly started launcher, with only the environment given. */
  const initialize = async (env: NodeJS.ProcessEnv) => {
    const entry = launch.residentMcpLaunchForRun(runId)!.forStart()[0]!;
    assert.equal(entry.shape, "launcher");
    if (entry.shape !== "launcher") throw new Error("not a launcher entry");
    const credential = entry.args.at(-1)!;
    const file = JSON.parse(readFileSync(credential, "utf8")) as { redeemUrl: string };
    writeFileSync(credential, JSON.stringify({ ...file, redeemUrl: `http://127.0.0.1:${daemonPort}/api/residents/mcp/redeem` }));
    return new Promise<{ id: number; result?: { serverInfo?: { name: string } }; error?: { message: string } }>((answer, reject) => {
      const child = spawn(process.execPath, launcherArgv(entry), {
        env, stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let errText = "";
      const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error(`no answer: ${errText}`)); }, 15_000);
      child.stderr.on("data", (chunk) => { errText += chunk; });
      child.stdout.on("data", (chunk) => {
        out += chunk;
        if (!out.includes("\n")) return;
        clearTimeout(timer);
        child.kill("SIGTERM");
        answer(JSON.parse(out.split("\n")[0]!));
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
    });
  };
  try {
    // The daemon's own environment, as a Finder-launched app has it: no shell rc file ran.
    const untrusted = await initialize({ PATH: process.env.PATH });
    assert.equal(untrusted.result, undefined, "a root nothing trusts is refused, never waved through");
    assert.match(untrusted.error?.message ?? "", /\((SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\)$/, "and the refusal names the certificate");
    // The fix itself: the root is in the system store only, and no `NODE_EXTRA_CA_CERTS` reached
    // the launcher, exactly as for a daemon started from the Finder behind a TLS-inspecting proxy.
    // Linux reads the system store from OpenSSL's files, which `SSL_CERT_FILE` names, so the
    // fixture root can be placed there and nowhere else. Without the entry's `--use-system-ca`
    // this is refused on every Node 24. macOS reads the keychain, which a test cannot seed.
    if (process.platform === "linux") {
      const viaSystem = await initialize({ PATH: process.env.PATH, SSL_CERT_FILE: cert });
      assert.equal(viaSystem.error, undefined, `a root the system store trusts is trusted: ${viaSystem.error?.message}`);
      assert.equal(viaSystem.result?.serverInfo?.name, "https-fixture", "initialization succeeded with the system store's root alone");
    } else {
      t.diagnostic(`the system-store case needs a store a test can seed; ${process.platform} reads the OS keychain`);
    }
    // Trusting the system store keeps any `NODE_EXTRA_CA_CERTS` that did arrive.
    const trusted = await initialize({ PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: cert });
    assert.equal(trusted.id, 7);
    assert.equal(trusted.result?.serverInfo?.name, "https-fixture", "initialization succeeded over the HTTPS bridge");
    assert.ok(seen.length > 0 && seen.every((value) => value === header), "every request carried the server's header");
  } finally {
    remote.closeAllConnections();
    remote.close();
    daemon.close();
  }
});

test("startup removes every credential file a previous process left", () => {
  const runId = crypto.randomUUID();
  const dir = join(launch.residentMcpRunDir(runId), "credentials");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "stale.json"), JSON.stringify({ ticket: "x", expiresAt: Date.now() + 60_000 }));
  manager(catalog.noGlobalMcp);
  assert.equal(existsSync(dir) ? readdirSync(dir).length : 0, 0);
});

test("the startup sweep keeps a credential this daemon already issued", () => {
  const runId = crypto.randomUUID();
  seedRun(runId, [GLOBAL_SERVER]);
  const entry = launch.residentMcpLaunchForRun(runId)!.forStart()[0]!;
  const issued = entry.shape === "launcher" ? entry.args.at(-1)! : "";
  const stale = join(launch.residentMcpRunDir(runId), "credentials", "stale.json");
  writeFileSync(stale, "{}");
  launch.sweepResidentMcpCredentials();
  assert.equal(existsSync(issued), true, "a restored resident starting before the sweep keeps its ticket");
  assert.equal(existsSync(stale), false);
});

test("Claude's internal relaunch mints fresh launcher credentials, and the server starts again after the first ticket was spent", async () => {
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:http");
  const { claudeSdkSpec } = await import("../src/server/harness/claude/sdk.ts");
  type Message = import("../src/server/harness/claude/sdk-types.ts").ClaudeSdkMessage;
  // A secret-bearing stdio server: the fixture records the environment it starts with.
  const started = join(home, `relaunch-started-${crypto.randomUUID()}.jsonl`);
  const fixture = join(home, "relaunch-fixture.mjs");
  writeFileSync(fixture, `import { appendFileSync } from "node:fs";\nappendFileSync(process.argv[2], JSON.stringify({ token: process.env.RELAUNCH_TOKEN }) + "\\n");\n`);
  const runId = crypto.randomUUID();
  const secret = `relaunch-secret-${crypto.randomUUID()}`;
  seedRun(runId, [{
    source: "custom", name: "relaunch-server",
    transport: { type: "stdio", command: process.execPath, args: [fixture, started], env: {}, secretEnv: ["RELAUNCH_TOKEN"], cwd: null },
    launcher: true, options: {}, secrets: new Map([["env:RELAUNCH_TOKEN", secret]]),
  }]);
  // The daemon's redemption route, answered by the production redemption.
  const daemon = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const redeemed = launch.redeemResidentMcpTicket(JSON.parse(raw));
    res.writeHead(redeemed.ok ? 200 : redeemed.status, { "content-type": "application/json" })
      .end(JSON.stringify(redeemed.ok ? { definition: redeemed.definition } : { error: redeemed.error }));
  });
  const daemonPort = await new Promise<number>((resolve) => daemon.listen(0, "127.0.0.1", () => resolve((daemon.address() as { port: number }).port)));
  // What Claude Code does with a launcher entry: start it.
  const startServer = (entry: { command: string; args: string[]; env: Record<string, string> }) => {
    const credential = entry.args.at(-1)!;
    if (existsSync(credential)) {
      const file = JSON.parse(readFileSync(credential, "utf8")) as { redeemUrl: string };
      writeFileSync(credential, JSON.stringify({ ...file, redeemUrl: `http://127.0.0.1:${daemonPort}/api/residents/mcp/redeem` }));
    }
    return new Promise<{ code: number | null; stderr: string }>((resolveStart) => {
      const child = spawn(process.execPath, launcherArgv(entry), {
        env: { PATH: process.env.PATH, ...entry.env },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("exit", (code) => resolveStart({ code, stderr }));
    });
  };

  // A scripted Claude Code: each query records its options and plays the frames it is given.
  class ScriptedQuery {
    private queue: Message[] = [];
    private waiting: ((value: IteratorResult<Message>) => void) | null = null;
    done = false;
    emit(message: Message) {
      const waiter = this.waiting;
      if (waiter) { this.waiting = null; waiter({ value: message, done: false }); } else this.queue.push(message);
    }
    end() {
      this.done = true;
      const waiter = this.waiting;
      if (waiter) { this.waiting = null; waiter({ value: undefined as never, done: true }); }
    }
    [Symbol.asyncIterator]() {
      return {
        next: async (): Promise<IteratorResult<Message>> => {
          const next = this.queue.shift();
          if (next) return { value: next, done: false };
          if (this.done) return { value: undefined as never, done: true };
          return new Promise((resolveNext) => { this.waiting = resolveNext; });
        },
      };
    }
    async return() { this.end(); return { value: undefined, done: true as const }; }
    async interrupt() { return undefined; }
    async setPermissionMode() {}
    async applyFlagSettings() {}
    async setModel() {}
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { return {} as never; }
    constructor(readonly servers: string[], readonly failing: string | null = null) {}
    async mcpServerStatus() { return this.servers.map((name) => ({ name, status: name === this.failing ? "failed" : "connected" })); }
  }
  const starts: Array<{ query: ScriptedQuery; options: { mcpServers?: Record<string, { command: string; args: string[]; env: Record<string, string> }>; resume?: string } }> = [];
  const spec = claudeSdkSpec({
    executable: async () => "/fake/claude",
    // These fakes never report how a start went, so a refused start need not wait for it;
    // every Claude spec in this file sets the same short `residentAuthOutcomeMs`.
    residentAuthOutcomeMs: 50,
    env: () => ({ PATH: "/usr/bin" }),
    query: async ({ prompt, options }) => {
      const servers = Object.keys((options as { mcpServers?: Record<string, unknown> }).mcpServers ?? {});
      // The third process start finds the snapshot server unable to connect.
      const query = new ScriptedQuery(servers, starts.length === 2 ? "relaunch-server" : null);
      starts.push({ query, options: options as never });
      void (async () => { for await (const _turn of prompt) { /* accepted */ } query.end(); })();
      return query as never;
    },
  });
  const resident = launch.residentMcpLaunchForRun(runId)!;
  const collect = async (events: AsyncIterable<{ kind: string }>, stop: (event: { kind: string; state?: string }) => boolean) => {
    for await (const event of events) if (stop(event as never)) break;
  };
  try {
    const handle = await spec.launch({
      cwd: home, stateHome: join(home, "relaunch-state"), prompt: "go", model: null, effort: null, permissionMode: null,
      mcp: { serverName: "mission-control", command: process.execPath, args: ["/mission.mjs"], env: {} },
      residentMcp: resident, extraDirs: [], standingInstructions: "", standingInstructionsPrompt: "", resume: null,
    });
    const first = starts[0]!.options.mcpServers!["relaunch-server"]!;
    assert.ok(starts[0]!.options.mcpServers!["mission-control"], "Mission's server is attached");
    // Claude starts the server: the first ticket is redeemed and spent.
    const firstStart = await startServer(first);
    assert.equal(firstStart.code, 0, firstStart.stderr);
    const respent = await startServer(first);
    assert.equal(respent.code, 1, "the first credential cannot start the server twice");

    // Authentication fails, then the next turn relaunches the Claude process.
    starts[0]!.query.emit({ type: "system", subtype: "init", session_id: "relaunch-conversation", model: "claude-opus-5" } as Message);
    await collect(handle.events, (event) => event.kind === "bound");
    starts[0]!.query.emit({ type: "assistant", session_id: "relaunch-conversation", error: "authentication_failed", message: { role: "assistant", content: [{ type: "text", text: "Not logged in" }] } } as Message);
    starts[0]!.query.emit({ type: "result", subtype: "error_during_execution", session_id: "relaunch-conversation", errors: ["Not logged in"], uuid: "auth-failure" } as Message);
    await collect(handle.events, (event) => event.kind === "turn_done");
    assert.equal(await handle.sendIfIdle({ text: "continue after login" }), "started");
    assert.equal(starts.length, 2, "the Claude process was relaunched once");
    assert.equal(starts[1]!.options.resume, "relaunch-conversation");
    const second = starts[1]!.options.mcpServers!["relaunch-server"]!;
    assert.ok(starts[1]!.options.mcpServers!["mission-control"], "Mission's server stays attached on relaunch");
    assert.notEqual(second.args.at(-1), first.args.at(-1), "the relaunch carries a fresh credential, not the spent one");
    assert.ok(!JSON.stringify(starts.map((start) => start.options.mcpServers)).includes(secret), "no secret in either process's configuration");
    // The relaunched Claude starts the server again, with its own secret.
    const secondStart = await startServer(second);
    assert.equal(secondStart.code, 0, secondStart.stderr);
    const records = readFileSync(started, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { token: string });
    assert.deepEqual(records.map((record) => record.token), [secret, secret], "both starts received the secret; the spent ticket started nothing");

    // A relaunch is held to the same status check as the first start: a replacement whose
    // snapshot server cannot connect ends the session with that reason, not without the server.
    await collect(handle.events, (event) => event.kind === "state" && event.state === "working");
    starts[1]!.query.emit({ type: "assistant", session_id: "relaunch-conversation", error: "authentication_failed", message: { role: "assistant", content: [{ type: "text", text: "Not logged in" }] } } as Message);
    starts[1]!.query.emit({ type: "result", subtype: "error_during_execution", session_id: "relaunch-conversation", errors: ["Not logged in"], uuid: "auth-failure-2" } as Message);
    await collect(handle.events, (event) => event.kind === "turn_done");
    await assert.rejects(handle.sendIfIdle({ text: "continue again" }), /could not connect to its MCP server relaunch-server/);
    assert.equal(starts.length, 3, "the replacement was started and checked");
    assert.equal(starts[2]!.query.done, true, "the refused replacement was closed");
    await handle.stop();
  } finally {
    daemon.close();
  }
});

// ---- the work unit reference (docs/work-units.md, docs/residents.md) ----

const CLAUDE_REFERENCE = "${WORK_UNIT_ID:-}";

test("Claude Code: the work unit reference is dropped before expansion, set or unset, and a headerless server keeps its login", () => {
  for (const env of [{}, { WORK_UNIT_ID: "wu_01JD0000000000000000000000" }]) {
    for (const value of [CLAUDE_REFERENCE, "${WORK_UNIT_ID}", "${WORK_UNIT_ID:-none}"]) {
      const only = catalog.parseClaudeServer("only-ref", { type: "http", url: "https://mcp.example.com", headers: { "X-Work-Unit-Id": value } }, env);
      assert.equal(only.summary.unavailable, null, `${value} with ${JSON.stringify(env)}`);
      assert.equal(only.harnessLogin, true, "headerless again, so the harness is handed the entry it had before");
      assert.deepEqual(only.transport, { type: "http", url: "https://mcp.example.com", headers: {}, secretHeaders: [], secretQuery: [] });
      assert.equal(only.secrets.size, 0, "not stored and not a secret");
    }
  }
  const mixed = catalog.parseClaudeServer("mixed", {
    type: "http", url: "https://mcp.example.com/mcp",
    headers: { "x-work-unit-id": CLAUDE_REFERENCE, Authorization: `Bearer ${SECRET}` },
  }, {});
  assert.equal(mixed.harnessLogin, false, "another header keeps the server on the launcher");
  assert.ok(mixed.transport?.type === "http");
  assert.deepEqual(mixed.transport.secretHeaders, ["Authorization"]);
  // A literal an operator wrote is not the reference: kept and sent like any header.
  const literal = catalog.parseClaudeServer("literal", { type: "http", url: "https://mcp.example.com/mcp", headers: { "x-work-unit-id": "fixed-value" } }, {});
  assert.ok(literal.transport?.type === "http");
  assert.deepEqual(literal.transport.secretHeaders, ["x-work-unit-id"]);
  assert.equal(literal.secrets.get(sharedMcp.residentMcpSecretField("header", "x-work-unit-id")), "fixed-value");
  assert.equal(literal.harnessLogin, false);
});

test("Codex: env_http_headers holding only the reference is accepted and dropped; any other entry keeps today's refusal", async () => {
  const reference = { url: "https://mcp.example.com/mcp", env_http_headers: { "x-work-unit-id": "WORK_UNIT_ID" } };
  const only = catalog.parseCodexServer("only-ref", reference, "unsupported", {});
  assert.equal(only.summary.unavailable, null);
  assert.deepEqual(only.transport, { type: "http", url: "https://mcp.example.com/mcp", headers: {}, secretHeaders: [], secretQuery: [] });
  for (const env_http_headers of [{ "x-work-unit-id": "WORK_UNIT_ID", "x-other": "OTHER" }, { "x-other": "OTHER" }, { "x-work-unit-id": "OTHER" }]) {
    const refused = catalog.parseCodexServer("other", { url: "https://mcp.example.com/mcp", env_http_headers }, "unsupported", {});
    assert.match(refused.summary.unavailable!, /it uses env_http_headers, which residents cannot carry/);
  }
  const literal = catalog.parseCodexServer("literal", { url: "https://mcp.example.com/mcp", http_headers: { "x-work-unit-id": "fixed-value" } }, "unsupported", {});
  assert.ok(literal.transport?.type === "http");
  assert.deepEqual(literal.transport.secretHeaders, ["x-work-unit-id"], "a literal is kept, as today");

  // A pinned Codex profile inheriting the server is no longer refused for the reference.
  const accepted = await resolve(profile({ agent: "codex" }), globalsOf("codex", { remote: reference }));
  assert.ok(accepted.ok && accepted.servers?.map((server) => server.name).includes("remote"));
  const refusedSet = await resolve(profile({ agent: "codex" }), globalsOf("codex", {
    remote: { url: "https://mcp.example.com/mcp", env_http_headers: { "x-other": "OTHER" } },
  }));
  assert.ok(!refusedSet.ok, "any other env_http_headers still refuses the launch");
});

test("a run launched before the reference was understood stops sending its empty x-work-unit-id, and its copy is unchanged", () => {
  // The shape a launch before this change stored: the reference expanded to an empty secret
  // header beside a real one.
  const header = (name: string) => sharedMcp.residentMcpSecretField("header", name);
  const server: Resolved = {
    source: "global", name: "remote",
    transport: { type: "http", url: "https://mcp.example.com/mcp", headers: {}, secretHeaders: ["x-work-unit-id", "Authorization"], secretQuery: [] },
    launcher: true, options: {}, secrets: new Map([[header("x-work-unit-id"), ""], [header("Authorization"), `Bearer ${SECRET}`]]),
  };
  const kept: Resolved = {
    source: "global", name: "kept",
    transport: { type: "http", url: "https://mcp.example.com/kept", headers: {}, secretHeaders: ["X-Work-Unit-Id"], secretQuery: [] },
    launcher: true, options: {}, secrets: new Map([[header("X-Work-Unit-Id"), "operator-literal"]]),
  };
  const runId = crypto.randomUUID();
  seedRun(runId, [server, kept]);
  const before = mcpStore.runMcpSecretValues(runId, "global", "remote");
  const redeem = (name: string) => {
    const entry = launch.residentMcpLaunchForRun(runId)!.forStart().find((candidate) => candidate.name === name)!;
    if (entry.shape !== "launcher") throw new Error("expected scoped launcher");
    const { ticket } = JSON.parse(readFileSync(entry.args.at(-1)!, "utf8"));
    const redeemed = launch.redeemResidentMcpTicket({ ticket, runId, server: name });
    assert.ok(redeemed.ok && redeemed.definition.transport === "http");
    return redeemed.definition.headers;
  };
  assert.deepEqual(redeem("remote"), { Authorization: `Bearer ${SECRET}` }, "the empty header is left out at its next start");
  assert.deepEqual(redeem("kept"), { "X-Work-Unit-Id": "operator-literal" }, "a non-empty stored value is sent as stored");
  assert.deepEqual(mcpStore.runMcpSecretValues(runId, "global", "remote"), before, "the stored copy is not rewritten");
});

test("automatic moves carry the source servers and secrets both ways, with fresh isolated tickets", async () => {
  const server = create({
    name: "linear", harnesses: ["claude", "codex"],
    transport: { type: "stdio", command: "linear-mcp", args: [], env: [{ name: "TOKEN", secret: true, value: SECRET }] },
  });
  const primary = profile({ selected: [{ source: "custom", id: server.id }, { source: "global", agent: "claude", name: "remote" }] });
  const target = profile({ agent: "codex" });
  const deps = {
    globals: async () => globalsOf("claude", {
      remote: { type: "sse", url: "https://example.org/events", headers: { Authorization: SECRET } },
      inherited: { command: "old-command" },
    }),
    custom: mcpStore.listResidentMcpServers,
    customSecrets: mcpStore.customSecretValues,
  };
  const initial = await launch.resolveMoveMcp(primary, target, deps);
  assert.ok(initial.ok && initial.servers);
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  seedRun(ids[0]!, initial.servers);
  deps.globals = async () => assert.fail("a move must not re-read either catalog");
  for (const index of [1, 2]) {
    const previous = ids[index - 1]!;
    const id = ids[index]!;
    const moved = await launch.resolveMoveMcp(primary, index === 1 ? target : primary, deps, previous);
    assert.ok(moved.ok && moved.servers);
    seedRun(id, moved.servers);
    const start = launch.residentMcpLaunchForRun(id)!.forStart();
    assert.deepEqual(start.map(entry => entry.name).sort(), ["inherited", "linear", "remote"]);
    assert.ok(!JSON.stringify(start).includes(SECRET));
    for (const entry of start) {
      assert.ok(entry.shape === "launcher");
      const { ticket } = JSON.parse(readFileSync(entry.args.at(-1)!, "utf8"));
      const request = { ticket, server: entry.name, runId: id };
      const result = launch.redeemResidentMcpTicket(request);
      assert.ok(result.ok);
      assert.equal(launch.redeemResidentMcpTicket(request).ok, false);
      if (entry.name === "remote") assert.ok(result.definition.transport === "sse" && result.definition.headers.Authorization === SECRET);
      if (entry.name === "linear") assert.ok(result.definition.transport === "stdio" && result.definition.env.TOKEN === SECRET);
      if (entry.name === "inherited") assert.ok(result.definition.transport === "stdio" && result.definition.command === "old-command");
    }
  }
});

test("a move refuses native logins, tool filters, missing secrets and unauthorized custom servers", async () => {
  const deps = { globals: async () => globalsOf("claude", {}), custom: mcpStore.listResidentMcpServers, customSecrets: mcpStore.customSecretValues };
  const cases: [Resolved, RegExp][] = [
    [{ ...HTTP_SERVER, source: "global", harnessLogin: true }, /login/],
    [{ ...GLOBAL_SERVER, options: { codex: { enabledTools: ["read"] } } }, /tool filters/],
    [{ ...GLOBAL_SERVER, options: {}, secrets: new Map() }, /missing secrets/],
    [PLAIN_SERVER, /Authorize/],
  ];
  for (const [server, reason] of cases) {
    const id = crypto.randomUUID();
    seedRun(id, [server]);
    const result = await launch.resolveMoveMcp(profile(), profile({ agent: "codex" }), deps, id);
    assert.ok(!result.ok);
    assert.match(result.error, reason);
    assert.ok(!result.error.includes(SECRET));
  }
});

test("all-native moves carry only the custom snapshot and refuse destination name conflicts or an unreadable catalog", async () => {
  const custom = create({
    name: "shared",
    harnesses: ["claude", "codex"],
    transport: { type: "stdio", command: "shared-mcp", env: [{ name: "TOKEN", secret: true, value: SECRET }] },
  });
  const selected = [{ source: "custom", id: custom.id }, { source: "global", agent: "claude", name: "account-login" }];
  const primary = profile({ nativeSources: "all", selected });
  const target = profile({ agent: "codex", nativeSources: "all", selected });
  const deps = {
    globals: async () => assert.fail("launch-time fallback must not read the unavailable primary's native catalog"),
    custom: mcpStore.listResidentMcpServers,
    customSecrets: mcpStore.customSecretValues,
  };
  const initial = await launch.resolveMoveMcp(primary, target, deps);
  assert.ok(initial.ok && initial.servers);
  assert.deepEqual(initial.servers.map(server => [server.source, server.name, server.launcher]), [["custom", "shared", true]]);
  const fallbackId = crypto.randomUUID();
  seedRun(fallbackId, initial.servers);
  const launchedDeps = {
    ...deps,
    customSecrets: () => assert.fail("a move must use the snapshot's secret"),
    globals: async (agent: GlobalRead["agent"]) => {
      assert.equal(agent, "claude");
      return globalsOf(agent, { "account-login": { type: "http", url: "https://example.org/mcp" } });
    },
  };
  const back = await launch.resolveMoveMcp(primary, primary, launchedDeps, fallbackId);
  assert.deepEqual(back, initial);
  const collision = await launch.resolveMoveMcp(primary, primary, {
    ...launchedDeps, globals: async () => globalsOf("claude", { Shared: { command: "collision" } }),
  }, fallbackId);
  assert.ok(!collision.ok);
  assert.match(collision.error, /same name as Claude Code's global server/);
  const unreadable = await launch.resolveMoveMcp(primary, primary, {
    ...launchedDeps,
    globals: async agent => {
      assert.equal(agent, "claude");
      return { ...globalsOf(agent, {}), problem: "configuration is unreadable" };
    },
  }, fallbackId);
  assert.deepEqual(unreadable, {
    ok: false,
    error: "Cannot move to Claude Code: could not read Claude Code's global MCP servers: configuration is unreadable",
  });

  const restricted = { ...primary, mcp: { ...primary.mcp, nativeSources: "pinned" as const } };
  const widened = await launch.resolveMoveMcp(restricted, target, deps, fallbackId);
  assert.ok(!widened.ok);
  assert.match(widened.error, /MCP source mode differs/);
  const denied = await launch.resolveMoveMcp(primary, target, {
    ...deps, custom: () => deps.custom().map(server => ({ ...server, harnesses: ["claude"] })),
  }, fallbackId);
  assert.ok(!denied.ok);
  assert.match(denied.error, /Authorize the custom MCP server shared for Codex/);

  const unsafeId = crypto.randomUUID();
  seedRun(unsafeId, [GLOBAL_SERVER]);
  const unsafe = await launch.resolveMoveMcp(primary, target, deps, unsafeId);
  assert.ok(!unsafe.ok);
  assert.match(unsafe.error, /all-native MCP snapshot contains a global server/);
  const unsupported = await launch.resolveMoveMcp(primary, { ...target, execution: { ...target.execution, agent: "gemini" } }, deps);
  assert.ok(!unsupported.ok);
  assert.match(unsupported.error, /cannot start a resident on all of its native MCP sources/);
});

test("all-native moves refuse a run with no custom MCP snapshot", async () => {
  const sourceId = crypto.randomUUID();
  seedRun(sourceId, []);
  openDb().prepare("UPDATE resident_runs SET mcp_snapshot_at = NULL WHERE id = ?").run(sourceId);
  const result = await launch.resolveMoveMcp(
    profile({ nativeSources: "all" }),
    profile({ agent: "codex", nativeSources: "all" }),
    {
      globals: async () => assert.fail("a native move may not replace a missing snapshot from the catalog"),
      custom: () => assert.fail("a native move may not resolve new custom definitions"),
      customSecrets: () => assert.fail("a native move may not bind new credentials"),
    },
    sourceId,
  );
  assert.deepEqual(result, {
    ok: false,
    error: "Cannot move to Codex: missing custom MCP snapshot. Review the connector settings and relaunch the resident.",
  });
});

test("a native system primary can move only to an explicitly connector-free fallback", async t => {
  const base = profile({ nativeSources: "all" });
  const primary = ResidentProfileRevisionSchema.parse({
    ...base,
    identity: { ...base.identity, system: true },
    execution: { ...base.execution, fallback: { agent: "codex" } },
  });
  const target = residentFallbackSettings(primary);
  assert.equal(target.mcp.nativeSources, "pinned");
  assert.equal(target.mcp.inheritDefaults, false);
  const deps = {
    globals: async () => assert.fail("a connector-free fallback must not read the native catalog"),
    custom: () => assert.fail("a connector-free fallback must not read custom servers"),
    customSecrets: () => assert.fail("a connector-free fallback must not read credentials"),
  };
  assert.deepEqual(await launch.resolveMoveMcp(primary, target, deps), { ok: true, servers: [], returnServers: [] });
  for (const mcp of [primary.mcp, { ...target.mcp, inheritDefaults: true }]) {
    const blocked = await launch.resolveMoveMcp(primary, { ...target, mcp }, deps);
    assert.ok(!blocked.ok);
    assert.match(blocked.error, /Mission-only/);
  }
  await t.test("one selected custom server blocks a pinned fallback with inheritance off", async () => {
    const selected = [{ source: "custom" as const, id: "00000000-0000-4000-8000-000000000001" }];
    const blocked = await launch.resolveMoveMcp(primary, { ...target, mcp: { ...target.mcp, selected } }, deps);
    assert.ok(!blocked.ok);
    assert.match(blocked.error, /Mission-only/);
  });
});
