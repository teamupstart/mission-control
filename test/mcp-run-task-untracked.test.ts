import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";

// `run_task` end to end from a session Mission Control does not track: a real stdio MCP child against
// the real daemon routes. Only the agent launch is faked.
void MISSION_TEST_MCP_DEPS;
ensureNativeStateLockAddon();

const home = realpathSync(tempDir("mission-mcp-untracked-"));
process.env.MISSION_HOME = home;
process.env.HOME = tempDir("mcp-untracked-user-home-");

const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { closeDb } = await import("../src/server/db.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
after(() => closeDb());

const repo = join(home, "repo");
mkdirSync(repo);
execFileSync("git", ["init", "-q", repo]);

test("run these three: each starts from an untracked session, the later ones waiting on the earlier", async (t) => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
  patchWorkflowPolicy({ repoAllowlist: [repo], liveEnabled: true });
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const launched: string[] = [];
  const dispatcher = (tasks as unknown as { dispatcher: { dispatch: (id: string) => Promise<unknown> } }).dispatcher;
  // As a real launch: the task is dispatching at once, and its agent's session appears a moment later.
  mock.method(dispatcher, "dispatch", async (id: string) => {
    launched.push(id);
    setTimeout(() => {
      const session = `agent-${launched.length}`;
      const cwd = join(home, session);
      registry.upsertTask({ ...registry.getTask(id)!, status: "running", worktreePath: cwd });
      registry.applyDiscovery([{ syntheticId: session, agent: "claude", name: session, nameSource: "process", cwd, gitBranch: "feat/x", gitRoot: cwd, repoRoot: repo, pid: 100, tty: null, terminals: [], startedAt: 0 }]);
      registry.applyHook({ agent: "claude", event: "Stop", sessionId: `${session}-episode`, cwd, transcriptPath: null, env: {} });
      registry.upsertTask({ ...registry.getTask(id)!, sessionId: session });
      registry.bindTaskToWorkEpisode(id, session);
    }, 600);
    return { ok: true };
  });
  const app = buildApp({ registry, tasks, queues: new QueueManager(registry), workflows: new WorkflowManager(registry), reviews: new ReviewManager(registry) });
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  await new Promise<void>((resolve) => (server.listening ? resolve() : server.once("listening", resolve)));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const env: Record<string, string | undefined> = {
    ...process.env, MISSION_API_TOKEN: ensureToken(), MISSION_PORT: String(address.port),
    TSX_TSCONFIG_PATH: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
    MISSION_SESSION_ID: undefined, MISSION_AGENT_SESSION_ID: undefined, CLAUDE_SESSION_ID: undefined,
    CLAUDE_CODE_SESSION_ID: "hand-started-session",
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const client = new Client({ name: "claude-code", version: "1" });
  t.after(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: repo,
    args: ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: env as Record<string, string>, stderr: "pipe",
  }));
  const run = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "run_task", arguments: args });
    return (result.content as Array<{ text: string }>).map((c) => c.text).join("\n");
  };

  const titles: string[] = [];
  const answers: string[] = [];
  for (const prompt of ["Migrate the billing tables", "Backfill the invoices", "Delete the old billing code"]) {
    // Every value is sent, as a previewed call would send it.
    answers.push(await run({ prompt, kind: "ship", agent: "claude", model: null, effort: null, workflowId: null, shelve: false, repo, ...(titles.length ? { dependsOn: [registry.listTasks().find((task) => task.title === titles.at(-1))!.id] } : {}) }));
    const filed = registry.listTasks().find((task) => task.intent === prompt);
    assert.ok(filed, answers.at(-1));
    titles.push(filed.title);
  }

  assert.match(answers[0]!, /^Started: /);
  assert.match(answers[1]!, /Depends on: .+It waits on /);
  assert.match(answers[2]!, /Depends on: .+It waits on /);
  assert.equal(launched.length, 1, "only the first has nothing to wait for");
  assert.equal(registry.pendingReviews().length, 0, "no approval card");
});
