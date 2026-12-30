import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tempDir } from "./temp-root.mjs";

// The `run_task` MCP tool, driven through a real stdio MCP child against a stand-in daemon: what it
// sends to say which call of which session this is, the one line it reports, and what each failure
// says about whether anything was created.
void MISSION_TEST_MCP_DEPS;

const home = realpathSync(tempDir("mission-mcp-run-task-"));
process.env.MISSION_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const cwd = join(home, "work");
mkdirSync(cwd, { recursive: true });

const set = (value: string, label: string) => ({ value, label, default: false });
const STARTED = {
  preview: false,
  plan: {
    repo: { path: "/work/mc", name: "mc" }, kind: set("ship", "Ship"), afterWork: { value: null, label: "None", default: true },
    provider: set("codex", "Codex"), model: { value: null, label: "harness default", default: true }, effort: { value: null, label: "harness default", default: true },
    dependsOn: [{ id: "t0", name: "Atlas" }],
  },
  task: { id: "t1", title: "Fix the flaky test" },
};

/** A real MCP child whose daemon answers every call with `answer`, or is not there at all. */
async function connect(t: TestContext, answer: { status: number; body: unknown } | null) {
  const sent: Array<Record<string, unknown>> = [];
  const server = serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (req) => {
      sent.push((await req.json()) as Record<string, unknown>);
      return Response.json(answer?.body ?? {}, { status: answer?.status ?? 200 });
    },
  });
  await new Promise<void>((resolve) => (server.listening ? resolve() : server.once("listening", resolve)));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const stop = () => new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
  if (answer === null) await stop();
  const env: Record<string, string | undefined> = {
    ...process.env, MISSION_HOME: home, MISSION_API_TOKEN: "test-token", MISSION_PORT: String(address.port),
    TSX_TSCONFIG_PATH: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
    MISSION_SESSION_ID: undefined, MISSION_AGENT_SESSION_ID: undefined, CLAUDE_SESSION_ID: undefined,
    CLAUDE_CODE_SESSION_ID: "claude-code-session",
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const client = new Client({ name: "claude-code", version: "1" });
  t.after(async () => {
    await client.close();
    await stop();
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd,
    args: ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: env as Record<string, string>, stderr: "pipe",
  }));
  const call = async (args: Record<string, unknown> = { prompt: "Fix the flaky test." }) => {
    const result = await client.callTool({ name: "run_task", arguments: args, _meta: { "claudecode/toolUseId": "toolu_1" } });
    const text = (result.content as Array<{ type: string; text: string }>).map((c) => c.text).join("\n");
    return { isError: Boolean(result.isError), text };
  };
  return { call, sent };
}

test("one call starts the task, naming the session and call, and reports title, repository, agent and dependencies", async (t) => {
  const { call, sent } = await connect(t, { status: 200, body: STARTED });
  const result = await call();
  assert.equal(result.isError, false, result.text);
  assert.equal(result.text, "Started: Fix the flaky test (repository mc, agent Codex). Depends on: Atlas.");
  assert.equal(sent.length, 1, "no preview and no approval card");
  assert.deepEqual([sent[0]!.sessionId, sent[0]!.toolUseId, sent[0]!.cwd], ["claude-code-session", "toolu_1", cwd]);
});

test("a refusal before anything is written says nothing was created", async (t) => {
  const { call } = await connect(t, { status: 409, body: { error: "mc is not trusted", code: "refused" } });
  assert.deepEqual(await call(), { isError: true, text: "Mission Control refused: mc is not trusted Nothing was created." });
});

test("a daemon that is not there is said to have created nothing", async (t) => {
  const { call } = await connect(t, null);
  const result = await call();
  assert.equal(result.isError, true);
  assert.match(result.text, /Could not reach Mission Control.*Nothing was created\.$/);
});

test("a server error says a retry will not file the task twice", async (t) => {
  const { call } = await connect(t, { status: 500, body: { error: "boom" } });
  assert.match((await call()).text, /may have been filed: calling run_task again with the same values will not file it twice/);
});
