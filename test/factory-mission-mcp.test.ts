import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { FactoryMissionToolsError } from "../src/server/factory-droid/diagnostics.ts";
import { createFactorySdk } from "../src/server/factory-droid/sdk.ts";
import type { SdkEvent, SdkLaunchOptions } from "../src/server/harness/types.ts";
import { capabilitiesFor } from "../src/shared/harness-capabilities.ts";
import { MISSION_MCP_ALLOWED_CALLS_ENV, MISSION_MCP_CALLER_HEADER, MISSION_MCP_TOOL_HEADER } from "../src/shared/mission-mcp-calls.ts";
import { MISSION_MCP_TOOLS, missionMcpDescriptor, verifyMissionMcpTools } from "../src/server/mission-mcp.ts";
import { tempDir } from "./temp-root.mjs";

// Offline round trip: a fake Droid registers the launch's Mission MCP server, connects the real
// server over stdio, and calls one attributed tool through it. No Factory credential is real.

const CALLS = capabilitiesFor("factory").scopedMissionMcp!.calls;
const API_KEY = "synthetic-droid-test";
const SERVER = fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url));
const TSX = import.meta.resolve("tsx");

interface DaemonRequest { url: string; tool?: string; caller?: string }

async function fixture(t: TestContext, mode: string, config: { readyMs?: number } = {}) {
  const stateDir = await realpath(tempDir("factory-mission-"));
  const childTmp = tempDir("factory-mission-child-");
  const cwd = join(stateDir, mode);
  const binary = join(stateDir, "droid.mjs");
  await mkdir(cwd);
  await copyFile(new URL("./fixtures/fake-factory-session.mjs", import.meta.url), binary);
  await chmod(binary, 0o700);
  await writeFile(join(stateDir, "FACTORY_API_KEY"), API_KEY, { mode: 0o600 });

  const requests: DaemonRequest[] = [];
  const daemon: Server = createServer((req: IncomingMessage, res) => {
    req.resume();
    req.on("end", () => {
      requests.push({
        url: req.url ?? "",
        tool: req.headers[MISSION_MCP_TOOL_HEADER] as string | undefined,
        caller: req.headers[MISSION_MCP_CALLER_HEADER] as string | undefined,
      });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => daemon.close(() => resolve())));
  const address = daemon.address();
  assert.ok(address && typeof address !== "string");

  const locator = randomBytes(32).toString("hex");
  const credentialDir = join(childTmp, "mission-control-agent-capabilities", `scouts-${address.port}`);
  const credential = join(credentialDir, createHash("sha256").update(`session:${locator}`).digest("hex"));
  await mkdir(credentialDir, { recursive: true });
  const descriptor = (calls: readonly string[] = CALLS) => ({
    serverName: "mission-control",
    command: process.execPath,
    args: ["--import", TSX, SERVER],
    env: {
      // The bundle is not built in unit runs, so tsx resolves the @shared alias from the repo.
      TSX_TSCONFIG_PATH: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
      MISSION_HOME: stateDir, HARNESS_HOME: stateDir, TMPDIR: childTmp,
      MISSION_API_TOKEN: "stub-token", MISSION_PORT: String(address.port),
      MISSION_SESSION_ID: "sdk:factory-mission", MISSION_SCOUT_SESSION_LOCATOR: locator,
      [MISSION_MCP_ALLOWED_CALLS_ENV]: calls.join(","),
    },
  });

  const opts: SdkLaunchOptions = {
    cwd, prompt: "", stateHome: join(stateDir, "disposable"), resume: null,
    model: null, effort: null, permissionMode: null, mcp: descriptor(), extraDirs: [],
    standingInstructions: "", standingInstructionsPrompt: "",
    workUnitId: "fixture-unit", traceContext: { traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01" },
    childOwner: { driverInstance: "driver", record: () => () => {} },
  };
  const sdk = createFactorySdk({
    stateDir, binary, enabled: () => true, missionReadyTimeoutMs: config.readyMs,
    verifyMissionTools: verifyMissionMcpTools,
  });
  async function launch(overrides: Partial<SdkLaunchOptions> = {}, factory = sdk) {
    const handle = await factory.launch({ ...opts, ...overrides });
    t.after(() => handle.stop());
    const stream = handle.events[Symbol.asyncIterator]();
    async function until<K extends SdkEvent["kind"]>(kind: K) {
      for (;;) {
        const event = await stream.next();
        assert.ok(!event.done, `stream ended before ${kind}`);
        if (event.value.kind === kind) return event.value as Extract<SdkEvent, { kind: K }>;
      }
    }
    return { handle, until, id: (await until("bound")).agentSessionId! };
  }
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
    await rm(childTmp, { recursive: true, force: true });
  });
  return {
    cwd, requests, launch, descriptor, opts, sdk, stateDir, binary,
    publish: (value: string) => writeFile(credential, value + "\n"),
    revoke: () => rm(credential, { force: true }),
    calls: async () => (await readFile(join(cwd, "calls.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { method: string }),
    result: async () => JSON.parse(await readFile(join(cwd, "mission-result.json"), "utf8")) as { isError?: boolean; content?: { text: string }[]; denied?: true },
  };
}

async function approvedCall(env: Awaited<ReturnType<typeof fixture>>, session: Awaited<ReturnType<typeof env.launch>>) {
  await session.handle.send({ text: "mission-status" });
  const { request } = await session.until("request");
  assert.equal(request.kind, "permission");
  assert.equal(request.operatorInboxOnly, true);
  assert.match(request.prompt, /Call Mission Control tool report_status/);
  await session.handle.answer(request.id, { kind: "option", number: 1, label: "Allow once" });
  await session.until("turn_done");
  return env.result();
}

test("registers the scoped server, waits for Droid to list its tools, and attributes a call after resume", async (t) => {
  const env = await fixture(t, "mcp");
  await env.publish("credential-one");
  const first = await env.launch();
  // Readiness is proven before any turn could depend on the tools.
  const methods = (await env.calls()).map((call) => call.method);
  assert.deepEqual(methods.slice(0, 2), ["droid.initialize_session", "droid.load_session"]);
  assert.equal(methods.includes("droid.add_user_message"), false);
  assert.ok(methods.includes("droid.list_mcp_servers") && methods.includes("droid.list_mcp_tools"));
  const registration = JSON.parse(await readFile(join(env.cwd, "registration.json"), "utf8"));
  assert.equal(registration.childKey, "", "Factory's key is blanked in the Mission server's environment");
  assert.ok(registration.keys.includes("MISSION_SESSION_ID") && registration.keys.includes(MISSION_MCP_ALLOWED_CALLS_ENV));

  const result = await approvedCall(env, first);
  assert.equal(result.isError ?? false, false);
  assert.deepEqual(env.requests.map(({ url, tool, caller }) => ({ url, tool, caller })), [
    { url: "/mcp/status", tool: "report_status", caller: "credential-one" },
  ]);

  await first.handle.stop();
  await env.publish("credential-two");
  const resumed = await env.launch({ resume: first.id });
  assert.deepEqual((await approvedCall(env, resumed)).isError ?? false, false);
  assert.equal(env.requests.at(-1)?.caller, "credential-two");
  assert.equal(env.requests.length, 2);
});

test("a resume whose tools are refused sends no turn and keeps the conversation's home", async (t) => {
  const env = await fixture(t, "mcp");
  const first = await env.launch();
  await first.handle.stop();
  await writeFile(join(env.cwd, "fail-mcp"), "");
  await assert.rejects(env.launch({ resume: first.id }), /refused or lost/);
  assert.equal((await env.calls()).some((call) => call.method === "droid.add_user_message"), false);
  await stat(join(env.stateDir, `factory-droid-${first.id}`));
});

test("a call without a readable session credential is refused before it reaches the daemon", async (t) => {
  const env = await fixture(t, "mcp");
  const session = await env.launch();
  const result = await approvedCall(env, session);
  assert.equal(result.isError, true);
  assert.match(result.content![0]!.text, /credential is not readable yet/);
  assert.equal(env.requests.length, 0);
});

test("a revoked credential stops attributing calls", async (t) => {
  const env = await fixture(t, "mcp");
  await env.publish("credential-one");
  const session = await env.launch();
  assert.equal((await approvedCall(env, session)).isError ?? false, false);
  await env.revoke();
  const refused = await approvedCall(env, session);
  assert.equal(refused.isError, true);
  assert.equal(env.requests.length, 1);
});

test("a Mission tool outside the approved subset is denied without reaching the operator", async (t) => {
  const env = await fixture(t, "mcp");
  await env.publish("credential-one");
  const session = await env.launch();
  await session.handle.send({ text: "mission-other" });
  await session.until("turn_done");
  assert.deepEqual(await env.result(), { denied: true });
  assert.equal(env.requests.length, 0);
});

for (const [mode, message] of [
  ["mcp-failed", /refused or lost/],
  ["mcp-shadow", /refused or lost/],
  ["mcp-disabled-tool", /refused or lost/],
  ["mcp-stale", /different Mission Control tool set/],
  ["mcp-never", /did not finish connecting/],
  ["mcp-connecting-forever", /did not finish connecting/],
  ["mcp-missing-tool", /did not finish connecting/],
] as const) {
  test(`${mode} stops the launch before any turn and never reports success`, async (t) => {
    const env = await fixture(t, mode, { readyMs: 6000 });
    await assert.rejects(env.launch({ prompt: "never sent" }), message);
    const methods = (await env.calls()).map((call) => call.method);
    assert.equal(methods.includes("droid.add_user_message"), false);
    assert.ok(methods.includes("droid.close_session"));
  });
}

test("refuses registrations broader than the approved subset or carrying Factory's key before spawning Droid", async (t) => {
  const env = await fixture(t, "mcp");
  const refusal = /session-scoped tool registration/;
  await assert.rejects(env.launch({ mcp: { ...env.descriptor(), serverName: "other" } }), refusal);
  await assert.rejects(env.launch({ mcp: env.descriptor(["report_status", "control_session"]) }), refusal);
  await assert.rejects(env.launch({ mcp: env.descriptor(["report_status"]) }), refusal);
  const withoutSession = env.descriptor();
  delete (withoutSession.env as Record<string, string>).MISSION_SESSION_ID;
  await assert.rejects(env.launch({ mcp: withoutSession }), refusal);
  const leaking = env.descriptor();
  (leaking.env as Record<string, string>).LEAK = API_KEY;
  await assert.rejects(env.launch({ mcp: leaking }), refusal);
  assert.deepEqual(await env.calls(), []);
});

test("a stale or unreachable bundle refuses the launch with the handshake's reason", async (t) => {
  const env = await fixture(t, "mcp");
  const stale = createFactorySdk({
    stateDir: env.stateDir, binary: env.binary, enabled: () => true,
    verifyMissionTools: async () => ({ ok: false, cause: "missing-tools", reason: "bundle publishes nothing, run: npm run build" }),
  });
  await assert.rejects(env.launch({}, stale), (error: unknown) => {
    assert.ok(error instanceof FactoryMissionToolsError);
    assert.equal(error.retryable, false);
    return /run: npm run build/.test(error.message);
  });
  const slow = createFactorySdk({
    stateDir: env.stateDir, binary: env.binary, enabled: () => true,
    verifyMissionTools: async () => ({ ok: false, cause: "unreachable", reason: "the handshake timed out" }),
  });
  await assert.rejects(env.launch({}, slow), (error: unknown) => {
    assert.ok(error instanceof FactoryMissionToolsError);
    assert.equal(error.retryable, true);
    return /timed out/.test(error.message);
  });
  assert.deepEqual(await env.calls(), []);
});

test("the bundle handshake probe gets a blank Factory key", async (t) => {
  const env = await fixture(t, "mcp");
  let probeEnv: Record<string, string> | null = null;
  const probing = createFactorySdk({
    stateDir: env.stateDir, binary: env.binary, enabled: () => true,
    verifyMissionTools: async (_tools, descriptor) => {
      probeEnv = { ...descriptor?.env };
      return { ok: true };
    },
  });
  const session = await env.launch({ mcp: env.descriptor() }, probing);
  await session.handle.stop();
  assert.equal(probeEnv!.FACTORY_API_KEY, "");
  assert.equal(JSON.stringify(probeEnv).includes(API_KEY), false);
});

test("the declared subset names only tools the bundle registers, and a bare launch registers nothing", async (t) => {
  for (const call of CALLS) assert.ok((MISSION_MCP_TOOLS as readonly string[]).includes(call), call);
  assert.equal(capabilitiesFor("factory").missionTools, null);
  const env = await fixture(t, "normal");
  const session = await env.launch({ mcp: null });
  await session.handle.stop();
  const methods = (await env.calls()).map((call) => call.method);
  assert.equal(methods.some((method) => method.startsWith("droid.list_mcp")), false);
  assert.equal(typeof missionMcpDescriptor, "function");
});
