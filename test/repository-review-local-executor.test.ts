import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// The incident's executable: a version-manager shim that cannot run without the operator's
// environment. Pinned as the located `node` before anything reads the locator, so a reviewer
// that asked the locator for `node` would launch it.
const shimDir = tempDir("repository-review-shim-");
const shim = join(shimDir, "node");
writeFileSync(shim, '#!/bin/sh\necho "mise ERROR node is not a valid shim" >&2\nexit 1\n');
chmodSync(shim, 0o755);
process.env.MISSION_NODE_BIN = shim;

const { localRepositoryExecutor } = await import("../src/server/workflows/repository-review.ts");
const { repositoryMcpServerPath } = await import("../src/server/config.ts");
const { REPOSITORY_DEFAULT_BUDGETS, REPOSITORY_HISTORY_POLICY_V1, REPOSITORY_OPERATION_IDS } = await import("../src/shared/repository-access.ts");
const { locateExecutable } = await import("../src/server/executables/locator.ts");
type Launch = import("../src/server/workflows/persona-workload/providers.ts").RepositoryProviderLaunch;

const git = (await locateExecutable("git"))!.path;

function repository() {
  const root = tempDir("repository-review-executor-");
  const run = (...args: string[]) => execFileSync(git, args, { cwd: root, encoding: "utf8", env: {
    PATH: "/usr/bin:/bin", HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" } }).trim();
  run("init", "-q");
  writeFileSync(join(root, "file.txt"), "one\n");
  run("add", "file.txt");
  run("commit", "-qm", "fixture");
  const head = run("rev-parse", "HEAD"), tree = run("rev-parse", "HEAD^{tree}"), blob = run("rev-parse", "HEAD:file.txt");
  const descriptor = { version: 1, snapshotDigest: "c".repeat(64), policyVersion: 1, objectView: "fixture", head, base: null,
    indexTree: tree, worktreeTree: tree, historyPolicy: REPOSITORY_HISTORY_POLICY_V1,
    retainedRevisions: [{ id: head, tree, parents: [] }], frontier: [], retainedCommitCount: 1, retainedBlobBytes: 4,
    worktree: [{ path: "file.txt", kind: "file", blob, binary: false, classifications: ["committed"] }], index: [] };
  return { materialize: async (identity: unknown) => ({ identity, descriptor, objectDirectory: join(root, ".git"), release: async () => {} }) };
}

async function launchOf(overrides: Parameters<typeof localRepositoryExecutor>[2]) {
  let captured: { launch: Launch; node: { command: string; env: Readonly<Record<string, string>> }; worker: string; linked: string } | undefined;
  const local = {
    recordHome: () => {},
    runProvider: async (launch: Launch, node: { command: string; env: Readonly<Record<string, string>> }, worker: string) => {
      const bin = launch.env.PATH!.split(":")[0]!;
      captured = { launch, node, worker, linked: readlinkSync(join(bin, "node")) };
      throw new Error("fixture stops before any provider runs");
    },
  };
  const executor = await localRepositoryExecutor(repository() as never, local as never, {
    binary: async id => (id === "git" ? git : "/fixture/claude"),
    providerEnvironment: async () => ({ ANTHROPIC_API_KEY: "fixture" }),
    ...overrides,
  });
  const id = `executor${Date.now()}`;
  for await (const _ of executor.dispatch({ version: 1, workloadId: id, attemptId: id, submissionId: id, idempotencyKey: id,
    accounting: { callId: id, runId: id, purpose: "inspector_review", attempt: 1 },
    execution: { provider: "claude", model: "fixture" }, prompt: "", images: [],
    artifact: { locator: "fixture", digest: "c".repeat(64) }, policy: { version: 1, operations: [...REPOSITORY_OPERATION_IDS] },
    budgets: { ...REPOSITORY_DEFAULT_BUDGETS, attemptMs: 30_000 }, deadline: Date.now() + 30_000,
    cancellationGeneration: 0, requiredCapability: "repository_evidence_v1" }, new AbortController().signal));
  assert.ok(captured, "the executor reached the provider launch");
  return captured;
}

test("the local reviewer launches its worker and repository MCP on Mission Control's own runtime, never the located node", async () => {
  const { launch, node, worker, linked } = await launchOf({});
  assert.deepEqual(node, { command: process.execPath, env: {} }, "the worker command runs on the daemon's runtime");
  assert.notEqual(node.command, shim);
  assert.equal(worker, join(dirname(repositoryMcpServerPath()), "provider.mjs"));
  assert.equal(linked, process.execPath, "env-node launchers resolve the same runtime");
  const mcpRuntime = launch.mcp.args.indexOf(process.execPath);
  assert.ok(mcpRuntime > 0, "the repository MCP runs on the daemon's runtime");
  assert.equal(launch.mcp.args[mcpRuntime + 1], repositoryMcpServerPath());
  assert.equal(launch.mcp.args.includes(shim), false);
  assert.equal(launch.env.ELECTRON_RUN_AS_NODE, undefined, "plain Node.js needs no run-as-Node variable");
});

test("inside the application every reviewer launch carries the Electron runtime's run-as-Node variable", async () => {
  const helper = "/Applications/Mission Control.app/Contents/Frameworks/Mission Control Helper.app/Contents/MacOS/Mission Control Helper";
  const { launch, node, linked } = await launchOf({ nodeRuntime: async () => ({ command: helper, env: { ELECTRON_RUN_AS_NODE: "1" } }) });
  assert.deepEqual(node, { command: helper, env: { ELECTRON_RUN_AS_NODE: "1" } }, "the worker argv carries the variable past the check supervisor");
  assert.equal(linked, helper);
  assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1", "the worker and every child it starts run the helper as Node.js");
  assert.equal(launch.env.PATH!.endsWith(":/usr/bin:/bin"), true);
  // The MCP child starts from `env -i`, so it inherits nothing: the variable precedes the runtime.
  assert.equal(launch.mcp.args[0], "-i");
  const runtimeAt = launch.mcp.args.indexOf(helper);
  assert.ok(launch.mcp.args.slice(1, runtimeAt).includes("ELECTRON_RUN_AS_NODE=1"));
  assert.ok(launch.mcp.args.slice(1, runtimeAt).includes("PATH=/usr/bin:/bin"));
});
