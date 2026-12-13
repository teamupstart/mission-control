import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DEFAULT_WORKFLOW_POLICY } from "../src/shared/workflow.ts";
import { REPOSITORY_DEFAULT_BUDGETS } from "../src/shared/repository-access.ts";
import { deferred } from "./helpers/deferred.ts";
import { settleRepositoryArtifacts } from "./helpers/repository-artifacts.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-inspector-deadline-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
after(async () => {
  await settleRepositoryArtifacts();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { WorkflowEngine } = await import("../src/server/workflows/engine.ts");
const { LocalPersonaWorkloadExecutor } = await import("../src/server/workflows/persona-workload/executor.ts");
const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
const { repository, capture, enableLocalInspector, localExecutor, seed } = await import("./helpers/local-inspector-accounting-fixture.ts");
type Launch = import("./helpers/local-inspector-accounting-fixture.ts").ProviderLaunch;

for (const [setting, minutes, dispatchDelay] of [[null, 20, 0], [10, 10, 0], [60, 60, 37_000]] as const) {
  const timing = dispatchDelay ? ` with a ${dispatchDelay / 1000}-second dispatch delay` : "";
  test(`MCP read expires without evidence and provider cancels at the ${setting ?? "default 20"}-minute Inspector deadline${timing}`, { timeout: 30_000 }, async t => {
    enableLocalInspector();
    const source = repository();
    t.after(() => rmSync(source.repo, { recursive: true, force: true }));
    const id = `deadline-${minutes}`;
    const store = seed(id, source.repo);
    store.seedWorkflowCommands();
    const command = store.getWorkflowCommand("inspector")!;
    assert.ok(store.replaceWorkflowCommandCas("inspector", command.revision, {
      ...command, timeoutMs: setting === null ? null : setting * 60_000,
    }).ok);
    const submissionId = `submission-${id}`;
    await capture(store, submissionId, source);

    const start = Date.now();
    const duration = minutes * 60_000;
    let providerStarted!: (launch: Launch) => void;
    const launched = new Promise<Launch>(resolve => { providerStarted = resolve; });
    const artifacts = WorkflowRepositoryArtifactService.forRoot(store);
    const executor = new LocalPersonaWorkloadExecutor({
      materializer: artifacts,
      repositoryMcpBundle: resolve("test/helpers/advance-repository-worker-clock.mjs"),
      nodeBinary: process.execPath,
      gitBinary: "/usr/bin/git",
      providerEnvironment: async () => ({}),
      providerBinary: async () => "/fixture/codex",
      providers: {
        claude: async () => { throw new Error("Unexpected provider"); },
        codex: async launch => {
          providerStarted(launch);
          await new Promise<void>(resolve => launch.signal.addEventListener("abort", () => resolve(), { once: true }));
          throw launch.signal.reason;
        },
      },
    });
    const finished = deferred();
    const engine = new WorkflowEngine(store, () => {
      if (store.latestAttemptForNode(submissionId, "inspect")?.state === "error") finished.resolve();
    }, {
      workflowPolicy: () => ({ ...DEFAULT_WORKFLOW_POLICY, checksEnabled: true, repoAllowlist: [source.repo] }),
      repositoryExecutor: executor,
    });
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    if (dispatchDelay) {
      // Snapshot lookup happens after the engine sets the deadline and before dispatch builds the request.
      const activeSnapshot = artifacts.activeSnapshot.bind(artifacts);
      t.mock.method(artifacts, "activeSnapshot", (id: string) => {
        t.mock.timers.tick(dispatchDelay);
        return activeSnapshot(id);
      }, { times: 1 });
    }
    engine.start();
    engine.activateSubmission(submissionId);
    try {
      const launch = await launched;
      assert.equal(launch.request.deadline, start + duration);
      const remaining = duration - dispatchDelay;
      assert.deepEqual(launch.request.budgets, { ...REPOSITORY_DEFAULT_BUDGETS, attemptMs: remaining });
      // Start the worker later than dispatch. Its absolute deadline must still win over its relative budget.
      const workerStart = Date.now() + 2_000;
      t.mock.timers.tick(remaining - 60_000);
      assert.equal(launch.signal.aborted, false, "the executor keeps the provider alive until the Command deadline");
      const client = new Client({ name: "inspector-fixture", version: "1" });
      const expireOnRead = join(launch.cwd, "expire-worker-on-read");
      try {
        await client.connect(new StdioClientTransport({
          ...launch.mcp, args: [...launch.mcp.args, String(workerStart), String(Date.now()), String(start + duration), expireOnRead],
        }));
        const read = await client.callTool({ name: "read", arguments: { path: "submitted.txt" } });
        const content = read.content as { text: string }[];
        const result = JSON.parse(content[0]!.text);
        assert.equal(result.status, "ok");
        assert.equal(result.items[0]?.text, "submitted");

        // Send a second read on the live transport. The fixture advances the worker clock
        // on ingress, before the worker handles it. The executor clock is still a minute behind.
        writeFileSync(expireOnRead, "");
        await assert.rejects(client.callTool({ name: "read", arguments: { path: "submitted.txt" } }),
          (error: unknown) => error instanceof McpError && error.code === ErrorCode.ConnectionClosed);
        assert.equal(launch.signal.aborted, false);
      } finally {
        await client.close();
      }
      t.mock.timers.tick(59_999);
      assert.equal(launch.signal.aborted, false);
      t.mock.timers.tick(1);
      assert.equal(launch.signal.aborted, true, "the executor cancels its provider at the deadline");
      // Flush the executor's stream poll before returning to real time for teardown.
      t.mock.timers.tick(10);
      t.mock.timers.reset();
      await finished.promise;
      // The supervisor sees the worker's cancelled read before the executor's terminal event.
      assert.match(store.latestAttemptForNode(submissionId, "inspect")?.error ?? "", /Repository query failed: cancelled/);
      const replay = await executor.reconcile(launch.request.workloadId, 0);
      assert.equal(replay.state, "terminal");
      assert.ok(replay.events.some(event => event.type === "repository_query"
        && event.audit.operation === "read" && event.audit.status === "ok" && event.audit.handles.length > 0));
      const expiredRead = replay.events.find(event => event.type === "repository_query" && event.audit.code === "cancelled");
      assert.ok(expiredRead?.type === "repository_query");
      assert.equal(expiredRead.audit.operation, "read");
      assert.equal(expiredRead.audit.items, 0);
      assert.deepEqual(expiredRead.audit.handles, []);
      const terminal = replay.events.find(event => event.type === "terminal");
      assert.deepEqual(terminal?.result, { status: "failed", code: "deadline" });
      assert.equal(existsSync(launch.cwd), false, "the executor removed its provider workspace");
    } finally {
      await engine.stop();
      await artifacts.reconcile();
    }
  });
}

test("Inspector reports a deadline failure without starting the provider when dispatch consumes the remaining time", { timeout: 30_000 }, async t => {
  enableLocalInspector();
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const store = seed("expired-at-dispatch", source.repo);
  store.seedWorkflowCommands();
  const command = store.getWorkflowCommand("inspector")!;
  const duration = 60_000;
  assert.ok(store.replaceWorkflowCommandCas("inspector", command.revision, { ...command, timeoutMs: duration }).ok);
  const submissionId = "submission-expired-at-dispatch";
  await capture(store, submissionId, source);

  const artifacts = WorkflowRepositoryArtifactService.forRoot(store);
  const snapshot = artifacts.activeSnapshot.bind(artifacts);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  t.mock.method(artifacts, "activeSnapshot", (id: string) => {
    t.mock.timers.tick(duration);
    return snapshot(id);
  }, { times: 1 });

  const provider = t.mock.fn(async () => { throw new Error("Expired dispatch reached the provider"); });
  const materialize = t.mock.method(artifacts, "materialize");
  const finished = deferred();
  const engine = new WorkflowEngine(store, () => {
    if (store.latestAttemptForNode(submissionId, "inspect")?.state === "error") finished.resolve();
  }, {
    workflowPolicy: () => ({ ...DEFAULT_WORKFLOW_POLICY, checksEnabled: true, repoAllowlist: [source.repo] }),
    repositoryExecutor: localExecutor(store, provider),
  });
  try {
    engine.start();
    engine.activateSubmission(submissionId);
    await finished.promise;
    assert.equal(Date.now(), start + duration);
    assert.match(store.latestAttemptForNode(submissionId, "inspect")?.error ?? "", /Repository workload failed: deadline/);
    assert.equal(materialize.mock.callCount(), 0);
    assert.equal(provider.mock.callCount(), 0);
  } finally {
    await engine.stop();
    await artifacts.reconcile();
  }
});
