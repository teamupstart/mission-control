import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import type { QueueManager } from "../src/server/queue.ts";
import type { ReviewManager } from "../src/server/reviews.ts";
import { deferred } from "./helpers/deferred.ts";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { managedCodexKeepsWebSearch } from "./helpers/managed-agent-policy.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";

test("Copilot on real Codex fallback creates a backlog task on request and refuses the same tool on a daily wake", {
  timeout: 60_000,
  // Machine policy, not product behaviour: CI runs this on Linux, where no managed policy applies.
  skip: managedCodexKeepsWebSearch() ?? false,
}, async t => {
  ensureNativeStateLockAddon();
  const root = realpathSync(tempDir("copilot-codex-"));
  const cwd = join(root, "resident");
  mkdirSync(cwd);
  const repository = join(root, "repo");
  seedGitRepo(repository);
  const native = join(root, "codex");
  mkdirSync(native);
  process.env.CODEX_HOME = native;
  process.env.MISSION_HOME = join(root, "state");
  process.env.MISSION_WORKSPACE_DIRS = root;
  const daemon = createServer();
  daemon.listen(0, "127.0.0.1");
  await once(daemon, "listening");
  t.after(() => { daemon.closeAllConnections(); daemon.close(); });
  process.env.MISSION_PORT = String((daemon.address() as AddressInfo).port);

  const { Registry } = await import("../src/server/registry.ts");
  const { TaskManager } = await import("../src/server/tasks.ts");
  const { buildApp } = await import("../src/server/routes.ts");
  const { closeDb, openDb } = await import("../src/server/db.ts");
  const { ensureToken } = await import("../src/server/auth.ts");
  const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
  const { HARNESSES } = await import("../src/server/harness/index.ts");
  const { codexSdkSpec } = await import("../src/server/harness/codex/sdk.ts");
  const { spawnAppServer } = await import("../src/server/harness/codex/sdk-deps.ts");
  const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
  const { humanResidentTurn, claimResidentWake } = await import("../src/server/residents/loop-store.ts");
  const { residentRunForTask } = await import("../src/server/residents/store.ts");
  const { writeRunMcpSnapshot } = await import("../src/server/residents/mcp-store.ts");
  const { resolveMoveMcp, residentMcpLaunchForRun } = await import("../src/server/residents/mcp-launch.ts");
  const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const app = buildApp({ registry, tasks, queues: {} as QueueManager, reviews: {} as ReviewManager });
  const outcomes: number[] = [];
  daemon.on("request", getRequestListener(async request => {
    const response = await app.fetch(request);
    if (new URL(request.url).pathname === "/mcp/v2/tasks") outcomes.push(response.status);
    return response;
  }));
  const stopCredentials = maintainScoutSessionCredentials(registry);
  const taskId = "copilot-task";
  const runId = seedResidentRun(taskId);
  const primary = residentRunForTask(taskId)!.run.settings;
  openDb().prepare("UPDATE resident_runs SET execution_slot = 'fallback' WHERE id = ?").run(runId);
  const run = residentRunForTask(taskId)!.run;
  const snapshot = await resolveMoveMcp(primary, run.settings, {
    custom: () => [], customSecrets: () => new Map(), globals: async () => assert.fail("unexpected catalog read"),
  });
  assert.ok(snapshot.ok && snapshot.returnServers, JSON.stringify(snapshot));
  writeRunMcpSnapshot(runId, snapshot.returnServers, Date.now(), true);
  const { agent, model, effort } = run.settings.execution;
  assert.equal(agent, "codex");
  writeFileSync(join(native, "models_cache.json"), JSON.stringify({ models: [{ slug: model, context_window: 100000, effective_context_window_percent: 90 }] }));
  writeFileSync(join(native, "config.toml"), '[mcp_servers.mission-control]\ncommand="unused"\ndefault_tools_approval_mode="approve"\n[mcp_servers.external]\ncommand="unused"\n');

  // Only the model is scripted. The lockfile's app-server decides whether the
  // restricted stdio child ever sees the call. The production HTTP route owns the write.
  const title = "Check the fixture";
  const request = "Create a backlog task called Check the fixture";
  const answers: string[] = [];
  let calls = 0;
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (req.url !== "/v1/responses") { res.writeHead(404).end(); return; }
      const { input } = JSON.parse(body);
      const last = input.at(-1);
      const output = [];
      if (last?.type === "function_call_output" && last.call_id === "call_" + calls) {
        answers.push(JSON.stringify(last.output));
      } else if (calls < 2 && last?.role === "user" && JSON.stringify(last).includes(calls ? "daily wake" : request)) {
        output.push({ type: "function_call", namespace: "mcp__mission_control", name: "create_task", call_id: "call_" + ++calls,
          arguments: JSON.stringify({ title, intent: "Check it", repository }) });
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      for (const item of output) send("response.output_item.done", { item, output_index: 0 });
      send("response.completed", { response: { id: "resp-" + calls, status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      res.end();
    });
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const port = (provider.address() as AddressInfo).port;
  const original = HARNESSES.codex.sdk;
  let launchFlags: readonly string[] = [];
  HARNESSES.codex.sdk = codexSdkSpec({ connect: async (args, dir, _, options) => {
    launchFlags = args;
    return spawnAppServer(
      resolve("node_modules/@openai/codex/bin/codex.js"), [
        ...args, "-c", 'model_provider="local"',
        "-c", `model_providers.local={name="fixture",base_url="http://127.0.0.1:${port}/v1",wire_api="responses",requires_openai_auth=false}`,
      ], dir, { PATH: process.env.PATH, HOME: root, CODEX_HOME: options?.codexHome },
    );
  } });
  const supervisor = new SdkSupervisor(registry);
  t.after(async () => {
    await supervisor.stopAll();
    HARNESSES.codex.sdk = original;
    provider.closeAllConnections();
    provider.close();
    stopCredentials();
    await tasks.stop();
    closeDb();
  });
  const session = await supervisor.start({
    agent, model, effort, name: "Copilot", cwd, prompt: "", taskId, permissionMode: null,
    residentMcp: residentMcpLaunchForRun(runId, run.settings.mcp.nativeSources),
    mcp: {
      serverName: "mission-control", command: process.execPath,
      args: ["--import", import.meta.resolve("tsx"), resolve("src/mcp/server.ts")],
      env: { TSX_TSCONFIG_PATH: resolve("tsconfig.json"), MISSION_HOME: process.env.MISSION_HOME, MISSION_PORT: process.env.MISSION_PORT,
        MISSION_API_TOKEN: ensureToken(), TMPDIR: process.env.TMPDIR! },
    },
  });
  registry.upsertTask(mkTask({ id: taskId, sessionId: session.id, agent, kind: "resident", status: "running", worktreePath: cwd }));
  const sendTurn = async (text: string) => {
    const done = deferred();
    let failure: string | undefined;
    const off = registry.onDriverTurnDone(event => {
      if (event.sessionId !== session.id) return;
      failure = event.failure?.message;
      done.resolve();
    });
    try {
      await supervisor.send(session.id, { text });
      await done.promise;
      assert.equal(failure, undefined);
    } finally {
      off();
    }
  };
  humanResidentTurn(runId);
  await sendTurn(request);
  assert.deepEqual(outcomes, [200], `POST /mcp/v2/tasks received ${outcomes.length} requests. Codex returned ${answers[0]}`);
  assert.match(answers[0]!, /backlog/);
  const approvals = launchFlags.filter(flag => flag.includes("approval_mode"));
  const { copilotRequirementTools } = await import("../src/server/mission-mcp.ts");
  assert.deepEqual(approvals, copilotRequirementTools().map(tool => `mcp_servers.mission-control.tools.${tool}.approval_mode="approve"`));
  assert.ok(claimResidentWake(runId, "loop", null, Date.now()));
  await sendTurn(run.settings.loop.prompt);
  assert.deepEqual(outcomes, [200, 403], answers[1]);
  assert.match(answers[1]!, /copilot_wake_cannot_act/);
  assert.deepEqual(tasks.list().filter(task => task.title === title).map(task => task.status), ["backlog"]);
  t.diagnostic("Real Codex and restricted stdio MCP, with a local model fixture. Human create_task → HTTP 200, daily wake → HTTP 403 copilot_wake_cannot_act, one backlog row.");
});
