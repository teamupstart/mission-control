/*
 * The Local Inspector's diff cap follows the review model the WorkflowEngine selects.
 *
 * Drives the real path: WorkflowEngine -> runCheck -> runLocalInspector -> RepositoryReview ->
 * LocalPersonaWorkloadExecutor -> a fake Claude provider, against the real WorkflowStore and a
 * captured repository artifact. The same ~500 KB submission blocks under a 200k-window model
 * (400,000-byte cap) and is reviewed under a 1M-window model (1,000,000-byte cap), so an engine
 * that stopped passing the Inspector's model to the stage would block both.
 */
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_WORKFLOW_POLICY, emptyWorkflowCommandView } from "../src/shared/workflow.ts";
import { settleRepositoryArtifacts } from "./helpers/repository-artifacts.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-local-inspector-cap-engine-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
after(async () => {
  await settleRepositoryArtifacts();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const CAP_KEYS = ["INSPECTOR_MAX_DIFF_BYTES", "MISSION_INSPECTOR_MAX_DIFF_BYTES", "FLEET_INSPECTOR_MAX_DIFF_BYTES",
  "HARNESS_INSPECTOR_MAX_DIFF_BYTES", "MISSION_INSPECTOR_MODEL"];
const savedEnv = CAP_KEYS.map(key => [key, process.env[key]] as const);
for (const key of CAP_KEYS) delete process.env[key];
after(() => { for (const [key, value] of savedEnv) if (value === undefined) delete process.env[key]; else process.env[key] = value; });

const { WorkflowEngine } = await import("../src/server/workflows/engine.ts");
const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
const { LocalPersonaWorkloadExecutor } = await import("../src/server/workflows/persona-workload/executor.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { InspectorConfigPatchSchema } = await import("../src/shared/protocol.ts");
const { seed, capture, audit, clean, usage } = await import("./helpers/local-inspector-accounting-fixture.ts");
type Store = import("./helpers/local-inspector-accounting-fixture.ts").Store;
type ProviderLaunch = import("./helpers/local-inspector-accounting-fixture.ts").ProviderLaunch;

const prior = InspectorConfigPatchSchema.parse(getInspectorConfig());
applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: true });
after(() => {
  setInspectorConfig(prior);
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: false });
});

/** A submitted commit over origin/main whose patch is about 500 KB. The caller removes `repo`. */
function largeSubmission(t: TestContext) {
  const repo = tempDir("mission-local-inspector-cap-engine-repo-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const commit = (name: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", name);
  git("init", "-q");
  commit("base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(join(repo, "large.ts"), "export const line = \"x\";\n".repeat(20_000));
  git("add", "large.ts");
  commit("submitted");
  return { repo, base, head: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") };
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = performance.now();
  while (!check()) {
    if (performance.now() - started > timeoutMs) throw new Error("timed out waiting for workflow engine");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function review(t: TestContext, id: string, model: string, timing?: {
  simulatedReviewMs: number;
  timeoutMs: number | null;
}) {
  setInspectorConfig({ enabled: true, localReview: true, runner: "claude", model });
  const source = largeSubmission(t);
  const store: Store = seed(id, source.repo);
  const submissionId = `submission-${id}`;
  await capture(store, submissionId, source);
  const launched: ProviderLaunch["request"]["execution"][] = [];
  const wallNow = Date.now;
  const executor = new LocalPersonaWorkloadExecutor({
    materializer: WorkflowRepositoryArtifactService.forRoot(store),
    repositoryMcpBundle: "/fixture/repository-mcp.mjs",
    nodeBinary: process.execPath,
    gitBinary: "/usr/bin/git",
    providerBinary: async () => "/fixture/claude",
    providerEnvironment: async () => ({}),
    providers: {
      claude: async (launch: ProviderLaunch) => {
        launched.push(launch.request.execution);
        await audit(launch);
        // Advance wall time to the provider's return so the real executor and supervisor
        // check the verdict against the deadline without a 15-minute test.
        if (timing) t.mock.method(Date, "now", () => wallNow() + timing.simulatedReviewMs);
        return { verdict: clean, usage };
      },
      codex: async () => { throw new Error("Local Inspector is configured for Claude"); },
    },
  });
  const engine = new WorkflowEngine(store, undefined, {
    workflowPolicy: () => ({ ...DEFAULT_WORKFLOW_POLICY, checksEnabled: true, repoAllowlist: [source.repo] }),
    repositoryExecutor: executor,
    ...(timing && {
      workflowCommand: (slot) => ({ ...emptyWorkflowCommandView(slot), timeoutMs: timing.timeoutMs }),
    }),
  });
  t.after(async () => { await engine.stop(); });
  engine.start();
  engine.activateSubmission(submissionId);
  const latest = () => store.latestAttemptForNode(submissionId, "inspect");
  await waitFor(() => latest()?.state === "completed" || latest()?.state === "error");
  return { attempt: latest(), launched, run: store.getRun(`run-${id}`) };
}

test("a 200k-window review model blocks a 500 KB submission at the 400,000-byte cap", { timeout: 30_000 }, async t => {
  const { attempt, launched, run } = await review(t, "cap-narrow", "claude-sonnet-4-5");
  assert.equal(attempt?.state, "error");
  assert.match(attempt?.error ?? "", /diff exceeds the Inspector byte cap/);
  assert.equal(run?.status, "blocked");
  assert.deepEqual(launched, [], "the provider never runs");
});

test("a 1M-window review model reviews the same submission under the 1,000,000-byte cap", { timeout: 30_000 }, async t => {
  const { attempt, launched } = await review(t, "cap-wide", "claude-sonnet-5");
  assert.equal(attempt?.state, "completed", attempt?.error ?? "");
  assert.match(JSON.stringify(attempt?.output), /"status":"passed"/);
  assert.equal(launched[0]?.model, "claude-sonnet-5", "the engine's selected model is the one the review ran on");
});

for (const { id, timeoutMs, state } of [
  { id: "old-timeout", timeoutMs: 600_000, state: "error" },
  { id: "default-timeout", timeoutMs: null, state: "completed" },
] as const) {
  test(`Local Inspector Sonnet 5.5 xhigh: a simulated 15-minute review is ${state === "error" ? "rejected at the old deadline" : "accepted with the new default"}`, { timeout: 30_000 }, async t => {
    const model = "claude-sonnet-5-5";
    const simulatedReviewMs = 15 * 60_000;
    const { attempt, launched } = await review(t, id, model, { simulatedReviewMs, timeoutMs });
    assert.deepEqual(launched, [{ provider: "claude", model, effort: "xhigh" }]);
    assert.equal(attempt?.state, state, attempt?.error ?? "");
    if (state === "error") assert.match(attempt?.error ?? "", /deadline/);
    else assert.match(JSON.stringify(attempt?.output), /"status":"passed"/);
  });
}
