// The `run_task` MCP tool from a session Mission Control does not track, driven through a real stdio
// MCP child against the real daemon routes. It starts with no inbox card (the card route would 404),
// a tracked session still gets one, a worker is refused, and a failure before anything is written
// says so without the words the mod reads as "a task may exist".
import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";

void MISSION_TEST_MCP_DEPS;
ensureNativeStateLockAddon();

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-run-task-untracked-"));
process.env.MISSION_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { closeDb } = await import("../src/server/db.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { mkTask, mkMuxHandle } = await import("./helpers/session-fixture.ts");

after(() => closeDb());

const gitRepo = (name: string): string => {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  return dir;
};
const repo = gitRepo("repo");
const untrustedRepo = gitRepo("untrusted");
const trackedRepo = gitRepo("tracked");
const workerTree = gitRepo("worker-tree");

const registry = new Registry();
const tasks = new TaskManager(registry);
const reviews = new ReviewManager(registry);
const app = buildApp({ registry, reviews, tasks, queues: new QueueManager(registry), workflows: new WorkflowManager(registry) });
registry.upsertTask(mkTask({ id: "busy", title: "Busy worker", status: "running", kind: "ship", sessionId: "s-busy", worktreePath: workerTree }));
const filed = () => registry.listTasks().filter((task) => task.id !== "busy");

beforeEach(() => {
  mock.restoreAll();
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
  patchWorkflowPolicy({ autoTrustRepos: false, repoAllowlist: [repo, trackedRepo], liveEnabled: true });
  // Starting would launch a real agent: file the same task as a shelved backlog row.
  const create = tasks.create.bind(tasks);
  mock.method(tasks, "create", (...args: Parameters<typeof tasks.create>) =>
    create({ ...args[0], backlog: true, enabled: false }, ...(args.slice(1) as [never, never, never, never, never])));
});

async function listen(t: TestContext): Promise<number> {
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => app.fetch(req) });
  await new Promise<void>((resolve) => (server.listening ? resolve() : server.once("listening", resolve)));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

/** A real MCP child run from `cwd` with only the session id Claude Code gives an MCP server. */
async function connect(t: TestContext, cwd: string, claudeSessionId: string, port?: number) {
  const env: Record<string, string | undefined> = {
    ...process.env, MISSION_HOME: home, MISSION_API_TOKEN: ensureToken(), MISSION_PORT: String(port ?? await listen(t)),
    TSX_TSCONFIG_PATH: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
    CLAUDE_CODE_SESSION_ID: claudeSessionId,
    MISSION_SESSION_ID: undefined, MISSION_AGENT_SESSION_ID: undefined, CLAUDE_SESSION_ID: undefined,
    TMUX: undefined, TMUX_PANE: undefined, WEZTERM_PANE: undefined, ITERM_SESSION_ID: undefined,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const client = new Client({ name: "claude-code", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd,
    args: ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: env as Record<string, string>, stderr: "pipe",
  }));
  const call = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "run_task", arguments: args });
    const text = (result.content as Array<{ type: string; text: string }>).map((c) => c.text).join("\n");
    return { isError: Boolean(result.isError), text };
  };
  /** Preview, then the values the preview says to send back. */
  const preview = async (extra: Record<string, unknown> = {}) => {
    const result = await call({ prompt: "fix the flaky login test", kind: "scout", dryRun: true, ...extra });
    const marker = "their answer there is the approval:\n";
    const at = result.text.lastIndexOf(marker);
    return { ...result, confirm: at < 0 ? {} : JSON.parse(result.text.slice(at + marker.length)) as Record<string, unknown> };
  };
  return { call, preview };
}

const FILED = /^(Started|Saved to the backlog|Saved as waiting \(not started yet\)): /;

test("an untracked session starts with no card instead of a 404, and a repeat of the call files nothing more", async (t) => {
  const { call, preview } = await connect(t, repo, "untracked-1");
  const previewed = await preview();
  assert.match(previewed.text, /does not track this session, so no approval card is filed/);
  assert.equal(filed().length, 0, "a preview creates nothing");

  const started = await call(previewed.confirm);
  assert.equal(started.isError, false, started.text);
  assert.match(started.text, FILED);
  assert.equal(filed().length, 1);
  assert.equal(registry.outstandingReviews().length, 0);

  const again = await call(previewed.confirm);
  assert.match(again.text, FILED);
  assert.match(again.text, /no second task was created/);
  assert.equal(filed().length, 1);

  // The same values from a second preview are a second start, not the first one's retry.
  const second = await preview();
  assert.notEqual(second.confirm.startId, previewed.confirm.startId);
  const other = await call(second.confirm);
  assert.equal(other.isError, false, other.text);
  assert.doesNotMatch(other.text, /no second task/);
  assert.equal(filed().length, 2);
});

test("a preview that promised an inbox card never starts without one", async (t) => {
  const before = filed().length;
  const { call, preview } = await connect(t, repo, "untracked-4");
  const previewed = await preview();
  // What a tracked session's preview carried, sent after the daemon no longer finds the session.
  const { startId: _start, ...card } = previewed.confirm;
  const bare = { ...card } as Record<string, unknown>;
  delete bare.approval;
  for (const values of [{ ...card, approval: "card" }, bare]) {
    const refused = await call(values);
    assert.equal(refused.isError, true);
    assert.match(refused.text, /Preview again\. Nothing was created/);
  }
  assert.equal(filed().length, before);
});

test("an untrusted repository still needs trustRepo, the refusal writes nothing, and the retry with it works", async (t) => {
  const before = filed().length;
  const { call, preview } = await connect(t, untrustedRepo, "untracked-2");
  const previewed = await preview();
  const { trustRepo, ...withoutTrust } = previewed.confirm;
  assert.equal(trustRepo, true);
  const refused = await call(withoutTrust);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /trustRepo: true.*Nothing was created/s);
  assert.doesNotMatch(refused.text, /may already exist/);
  assert.equal(filed().length, before);
  assert.equal(getWorkflowPolicy().repoAllowlist.includes(untrustedRepo), false);

  const started = await call(previewed.confirm);
  assert.equal(started.isError, false, started.text);
  assert.equal(filed().length, before + 1);
  assert.equal(getWorkflowPolicy().repoAllowlist.includes(untrustedRepo), true);
});

test("a session inside a worker's worktree is refused and creates nothing", async (t) => {
  const before = filed().length;
  const { call } = await connect(t, workerTree, "untracked-worker");
  for (const dryRun of [true, false]) {
    const refused = await call({ prompt: "x", kind: "scout", dryRun });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /not available inside a Mission Control worker.*Nothing was created/s);
  }
  assert.equal(filed().length, before);
});

test("with the daemon unreachable the real call says nothing was created, so the approval survives", async (t) => {
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const port = (closed.address() as { port: number }).port;
  await new Promise<void>((resolve) => closed.close(() => resolve()));
  const { call } = await connect(t, repo, "untracked-3", port);
  const failed = await call({ prompt: "x", kind: "scout" });
  assert.equal(failed.isError, true);
  assert.match(failed.text, /Could not reach Mission Control.*Nothing was created/s);
  assert.doesNotMatch(failed.text, /may already exist/);
});

test("a tracked session found by CLAUDE_CODE_SESSION_ID still gets the inbox card", async (t) => {
  const before = filed().length;
  registry.applyDiscovery([{
    syntheticId: "tracked-1", agent: "claude", name: "tracked-1", nameSource: "process", cwd: trackedRepo, gitBranch: "main",
    pid: 1, tty: "ttys1", terminals: [mkMuxHandle({ session: "tracked-1", windowName: "w", windowIndex: 0, paneId: "%1" })],
    startedAt: 0,
  } as DiscoveredSession]);
  // The session's directory is elsewhere, so only the id can find it.
  const { call, preview } = await connect(t, repo, "tracked-1");
  const previewed = await preview();
  assert.match(previewed.text, /files an approval card/);
  const pending = call(previewed.confirm);
  let settled: string | null = null;
  void pending.then((result) => { settled = result.text; });
  const deadline = Date.now() + 10_000;
  let card;
  while (!(card = registry.outstandingReviews("tracked-1")[0])) {
    assert.equal(settled, null, `the call finished before the card appeared: ${settled}`);
    assert.ok(Date.now() < deadline, "no approval card appeared on the tracked session");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(filed().length, before, "nothing is created before the card is answered");
  reviews.resolve(card.id, "answer", "Decline", "human", [{ decisionId: "q", selected: ["o1"], other: null }]);
  const declined = await pending;
  assert.match(declined.text, /did not approve.*Nothing was created/s);
  assert.equal(filed().length, before);
});
