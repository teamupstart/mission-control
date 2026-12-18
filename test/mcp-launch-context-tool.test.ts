import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";

// The `get_launch_context` MCP tool, driven through a real stdio MCP child against the real daemon
// routes: the request it builds (task, cwd, session only when it has one), the sections it returns
// unchanged, and each refusal coming back as an error result in the daemon's words.
void MISSION_TEST_MCP_DEPS;
ensureNativeStateLockAddon();

const home = realpathSync(tempDir("mission-mcp-launch-context-"));
process.env.MISSION_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { closeDb, insertStandingInstructions } = await import("../src/server/db.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const operatorDir = join(home, "operator");
const workerTree = join(home, "worker-tree");
mkdirSync(operatorDir, { recursive: true });
mkdirSync(workerTree, { recursive: true });

const registry = new Registry();
const app = buildApp({
  registry, tasks: new TaskManager(registry), queues: new QueueManager(registry),
  workflows: new WorkflowManager(registry), reviews: new ReviewManager(registry),
});
const setFlag = (enabled: boolean) => assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled }).ok, true);

const addTask = (over: Parameters<typeof mkTask>[0] & { id: string }) => registry.upsertTask(mkTask({ title: over.id, createdAt: 1_000, updatedAt: 1_000, ...over }));
addTask({ id: "mcp-1", title: "Rework billing", callSign: "Quasar", status: "done", kind: "ship", sessionId: "mcp-ended" });
insertStandingInstructions({
  noteKey: "mcp-ended", text: "Never use an em dash.", mechanism: "claude-append-system-prompt",
  sources: [{ repoPath: "/r", matchedKey: null }], createdAt: 1, repoTaskSkills: null,
});
addTask({ id: "twin-1", title: "Twin one", callSign: "Twin", status: "done", kind: "ship", sessionId: "s-twin-1" });
addTask({ id: "twin-2", title: "Twin two", callSign: "Twin", status: "done", kind: "ship", sessionId: "s-twin-2" });
addTask({ id: "busy", title: "Busy worker", status: "running", kind: "ship", sessionId: "s-busy", worktreePath: workerTree });

/** A real MCP child run from `cwd`, calling a daemon that records each launch-context request. */
async function connect(t: TestContext, cwd: string, session?: string, clientName = "claude-code") {
  const seen: string[] = [];
  const server = serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/dispatch/launch-context") seen.push(url.search);
      return app.fetch(req);
    },
  });
  await new Promise<void>((resolve) => (server.listening ? resolve() : server.once("listening", resolve)));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: Record<string, string | undefined> = {
    ...process.env, MISSION_HOME: home, MISSION_API_TOKEN: ensureToken(), MISSION_PORT: String(address.port),
    // The child runs from `cwd`, so tsx is told where the `@shared` aliases are.
    TSX_TSCONFIG_PATH: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
    MISSION_SESSION_ID: session, MISSION_AGENT_SESSION_ID: undefined, CLAUDE_SESSION_ID: undefined,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const client = new Client({ name: clientName, version: "1" });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd,
    args: ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: env as Record<string, string>, stderr: "pipe",
  }));
  const call = async (task?: string, extra: { part?: string | string[]; shaper?: string } = {}) => {
    const result = await client.callTool({ name: "get_launch_context", arguments: { ...(task === undefined ? {} : { task }), ...extra } });
    const text = (result.content as Array<{ type: string; text: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    return { isError: Boolean(result.isError), text };
  };
  return { call, seen };
}

test("a hand-started session reads the sections unchanged, sending the task and its cwd and no session", async (t) => {
  setFlag(true);
  const { call, seen } = await connect(t, operatorDir);
  const result = await call("quasar");
  assert.equal(result.isError, false, result.text);
  const answer = JSON.parse(result.text) as { task: { callSign: string }; liveSession: boolean; launch: { sections: { id: string; text: string | null }[] } };
  assert.equal(answer.task.callSign, "Quasar");
  assert.equal(answer.liveSession, false);
  assert.equal(answer.launch.sections.find((s) => s.id === "standing")!.text, "Never use an em dash.");
  assert.equal(seen.length, 1);
  const query = new URLSearchParams(seen[0]);
  assert.equal(query.get("task"), "quasar");
  assert.equal(query.get("cwd"), operatorDir);
  assert.equal(query.has("session"), false, "no session id: the tool never invents one");
});

test("the tool sends its session id when it has one, and a name that fits several tasks answers with the candidates, not an error", async (t) => {
  setFlag(true);
  const { call, seen } = await connect(t, operatorDir, "hand-started-1");
  const result = await call("Twin");
  assert.equal(result.isError, false, result.text);
  const answer = JSON.parse(result.text) as { reason: string; finished: boolean; candidates: { id: string; finished: boolean }[] };
  assert.equal(answer.reason, "ambiguous");
  assert.deepEqual(answer.candidates.map((c) => c.id).sort(), ["twin-1", "twin-2"]);
  assert.equal(new URLSearchParams(seen[0]).get("session"), "hand-started-1");
  // The id settles it.
  assert.equal((await call("twin-2")).isError, false);
  assert.equal(JSON.parse((await call("twin-2")).text).task.id, "twin-2");
});

test("part and shaper reach the daemon, one part or several, and a call with no task asks for the candidates", async (t) => {
  setFlag(true);
  const { call, seen } = await connect(t, operatorDir);
  const one = JSON.parse((await call("quasar", { part: "standing" })).text) as { parts: string[] };
  assert.deepEqual(one.parts, ["standing"]);
  assert.equal(new URLSearchParams(seen[0]).get("part"), "standing");
  const several = JSON.parse((await call("quasar", { part: ["text", "shapers"], shaper: "Git history" })).text) as { parts: string[] };
  assert.deepEqual(several.parts, ["shapers", "text"]);
  assert.equal(new URLSearchParams(seen[1]).get("part"), "text,shapers");
  assert.equal(new URLSearchParams(seen[1]).get("shaper"), "Git history");
  const missing = await call();
  assert.equal(missing.isError, false, missing.text);
  assert.equal(new URLSearchParams(seen[2]).has("task"), false, "no task is asked for as none, never guessed");
  assert.equal(JSON.parse(missing.text).reason, "missing");
  const bad = await call("quasar", { part: "bogus" as never });
  assert.equal(bad.isError, true, "an unknown part is refused by the tool's own schema");
});

test("a harness that shows the raw result (Codex, Pi) gets labelled plain-text parts and a numbered candidate list", async (t) => {
  setFlag(true);
  const { call } = await connect(t, operatorDir, undefined, "codex-mcp-client");
  const parts = await call("quasar", { part: ["standing", "after-work"] });
  assert.equal(parts.isError, false, parts.text);
  assert.match(parts.text, /^Rework billing "Quasar"/);
  assert.match(parts.text, /\nStanding {2}system prompt/);
  assert.match(parts.text, /\nNever use an em dash\./);
  assert.match(parts.text, /\nAfter work {2}not recorded\n/);
  assert.throws(() => JSON.parse(parts.text), "labelled text, not JSON");
  const pick = await call("Twin");
  assert.match(pick.text, /^2 tasks fit "Twin"/);
  assert.match(pick.text, /\n1\. Twin /);
  assert.match(pick.text, /\n2\. Twin /);
});

test("a call from inside a worker's worktree is an error carrying the daemon's refusal", async (t) => {
  setFlag(true);
  const { call } = await connect(t, workerTree);
  const result = await call("Quasar");
  assert.equal(result.isError, true);
  assert.match(result.text, /403/);
  assert.match(result.text, /worker_refused/);
  assert.match(result.text, /not available inside a Mission Control worker/);
});

test("with Headless mode off the error says so and names the fix", async (t) => {
  setFlag(false);
  const { call } = await connect(t, operatorDir);
  const result = await call("Quasar");
  assert.equal(result.isError, true);
  assert.match(result.text, /404/);
  assert.match(result.text, /headless-mode/);
  assert.match(result.text, /Headless mode is off: turn on the Headless mode preview/);
  setFlag(true);
});
