import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, beforeEach, test } from "node:test";
import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { gitIn, mkOriginAndClone, seedGitRepo } from "./helpers/git-fixture.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import type { AgentType, ResetResult, TaskKind } from "../src/shared/types.ts";

const home = realpathSync(tempDir("mission-bugfix-task-"));
process.env.MISSION_HOME = home;
process.env.MISSION_CLAUDE_BIN = "/bin/echo";
process.env.MISSION_CODEX_BIN = "/bin/echo";
process.env.MISSION_PI_BIN = "/bin/echo";
process.env.MISSION_AGY_BIN = "/bin/echo";
process.env.MISSION_PI_EXTENSION = join(home, "missing-pi-extension.js");
process.env.MISSION_CODEX_HOOK = join(home, "codex-hook.mjs");
writeFileSync(process.env.MISSION_CODEX_HOOK, "// Launch fixture.\n");
process.env.MISSION_MCP_SERVER = join(home, "server.mjs");
writeFileSync(process.env.MISSION_MCP_SERVER, "// Launch fixture.\n");

const MISSION_DESCRIPTOR = {
  serverName: "mission-control",
  command: "/usr/bin/node",
  args: [process.env.MISSION_MCP_SERVER],
  env: {},
};

const { Registry } = await import("../src/server/registry.ts");
const { Dispatcher } = await import("../src/server/dispatcher.ts");
const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
const { HARNESSES } = await import("../src/server/harness/index.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { setHarnessesConfig } = await import("../src/server/harnesses.ts");
const { applyFeatureFlagIntent, reloadFeatureFlags } = await import("../src/server/feature-flags/index.ts");
const { GEMINI_INTEGRATION_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { withTaskKindContract } = await import("../src/server/task-contract.ts");
const { deferredImperativeList, taskCompletionContract } = await import("../src/shared/task-completion.ts");
const { kindMissionMcpRequirement } = await import("../src/server/mission-mcp.ts");
const { prepareTaskRepositories } = await import("../src/server/task-repository-preparation.ts");
const { buildVerifyPrompt } = await import("../src/server/foreman/queue-prompt.ts");
const { GRILL_FIRST_HEADING } = await import("../src/server/grill-first.ts");
const { asyncInputReceipt } = await import("../src/shared/async-input.ts");
const { formatResponse } = await import("../src/shared/review-item.ts");
const { reportBucket } = await import("../src/shared/session.ts");
const { mkMuxHandle } = await import("./helpers/session-fixture.ts");
const { innermostTerminalResourceId } = await import("../src/shared/pane.ts");

type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;

const cleanupRoots: string[] = [home];

after(() => {
  closeDb();
  for (const root of cleanupRoots) rmSync(root, { recursive: true, force: true });
  delete process.env.MISSION_CLAUDE_BIN;
  delete process.env.MISSION_CODEX_BIN;
  delete process.env.MISSION_PI_BIN;
  delete process.env.MISSION_AGY_BIN;
  delete process.env.MISSION_PI_EXTENSION;
  delete process.env.MISSION_CODEX_HOOK;
  delete process.env.MISSION_MCP_SERVER;
});

beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
  reloadFeatureFlags();
});

function seedRepo(name: string): string {
  const repo = join(home, name);
  seedGitRepo(repo, { branch: "main", files: { "app.ts": "export const ok = true;\n" } });
  return repo;
}

function fakeSupervisor(registry: InstanceType<typeof Registry>) {
  const starts: Parameters<SdkSupervisor["start"]>[0][] = [];
  const supervisor = {
    starts,
    async start(input: Parameters<SdkSupervisor["start"]>[0]) {
      starts.push(input);
      return registry.registerSdkSession({
        id: `sdk:${starts.length}`,
        agent: input.agent,
        name: input.name,
        cwd: input.cwd,
        gitBranch: input.gitBranch ?? null,
        gitRoot: input.gitRoot ?? null,
        repoRoot: input.repoRoot ?? null,
        taskId: input.taskId ?? null,
      });
    },
    async stop() {},
  };
  return supervisor as unknown as SdkSupervisor & { starts: typeof starts };
}

function assertBugfixGuidance(prompt: string, intent: string) {
  assert.ok(prompt.startsWith(`${intent}\n\n`), "operator intent stays first");
  assert.match(prompt, /## Bug fix task/);
  assert.match(prompt, /deep root-cause investigation and reproduce the bug where practical before framing options/i);
  assert.match(prompt, /unnecessary edge case, behavior, or feature that could be avoided, simplified, or removed/i);
  assert.match(prompt, /Do not add a knee-jerk "delete the feature" option on every bug/i);
  assert.match(prompt, /When warranted, include that remove\/simplify\/avoid path as one of the discrete options with clear tradeoffs alongside targeted fix approaches/i);
  assert.match(prompt, /Asking through `request_input`/);
  assert.match(prompt, /if `request_input` returns a receipt rather than an answer.*end your turn/i);
  assert.match(prompt, /reproduction or regression check demonstrating the repaired, simplified, or removed behavior/i);
  const investigationIdx = prompt.indexOf("- Investigation:");
  const framingIdx = prompt.indexOf("- Framing options (questioning necessity):");
  const askingIdx = prompt.indexOf("- Asking through `request_input`:");
  const waitingIdx = prompt.indexOf("- Waiting on an async receipt:");
  const verificationIdx = prompt.indexOf("- Verification:");
  assert.ok(
    investigationIdx > 0
      && framingIdx > investigationIdx
      && askingIdx > framingIdx
      && waitingIdx > askingIdx
      && verificationIdx > waitingIdx,
    "bugfix stage guidance must order investigation, framing options, asking, waiting, and verification",
  );
  assert.match(prompt, /## Bug fix task completion handoff/);
  const contract = taskCompletionContract("bugfix")!;
  assert.ok(prompt.includes(`do not ${deferredImperativeList(contract)}`));
  const expectedOrderedBlock = contract.complete
    .map((requirement, index) => `${index + 1}. ${requirement}`)
    .join("\n");
  assert.ok(
    prompt.includes(expectedOrderedBlock),
    `bugfix prompt did not render the ordered completion sequence block:\n${expectedOrderedBlock}`,
  );
  for (const requirement of contract.complete) {
    assert.equal(
      prompt.split(requirement).length - 1,
      1,
      `repeated exact completion wording detected in bugfix prompt: ${requirement}`,
    );
  }
}

test("bugfix contract delivers investigation, tradeoffs, request_input wait, and deferred shipping without changing other kinds", () => {
  const bugfixPrompt = withTaskKindContract(mkTask({ kind: "bugfix" }), "Retry loop drops 503 responses");
  assertBugfixGuidance(bugfixPrompt, "Retry loop drops 503 responses");

  // Ship, document, scout, plan, and chat keep their existing behavior outside bugfix.
  const shipPrompt = withTaskKindContract(mkTask({ kind: "ship" }), "Add retry jitter");
  assert.match(shipPrompt, /## Ship task completion handoff/);
  assert.doesNotMatch(shipPrompt, /## Bug fix task/);
  assert.doesNotMatch(shipPrompt, /request_input/);

  const docPrompt = withTaskKindContract(mkTask({ kind: "document" }), "Update retry docs");
  assert.match(docPrompt, /## Document task/);
  assert.doesNotMatch(docPrompt, /## Bug fix task/);

  const chatPrompt = withTaskKindContract(mkTask({ kind: "chat" }), "Let's discuss retries");
  assert.doesNotMatch(chatPrompt, /## Bug fix task/);
  assert.doesNotMatch(chatPrompt, /## Ship task completion handoff/);
});

test("bugfix completion contract stays aligned between delivered prompt and Foreman verify prompt", () => {
  const contract = taskCompletionContract("bugfix")!;
  const delivered = withTaskKindContract(mkTask({ kind: "bugfix" }), "Fix stale cache invalidation");
  const verifyPrompt = buildVerifyPrompt({
    session: { name: "bugfix-work", cwd: "/work/demo", gitBranch: "fix/cache" },
    intent: "Fix stale cache invalidation",
    round: 0,
    diff: "diff --git a/cache.ts b/cache.ts\n+invalidate();\n",
    diffTruncated: false,
    diffMayIncludeOtherWork: false,
    transcript: [],
    transcriptTruncated: false,
    standards: [],
    standardsTruncated: false,
    instructions: "",
    priorGaps: [],
    completionContract: contract,
  });

  const policyStart = verifyPrompt.indexOf("## Trusted completion boundary");
  const evidenceFence = verifyPrompt.indexOf("BEGIN UNTRUSTED EVIDENCE");
  assert.ok(policyStart > 0 && policyStart < evidenceFence);

  for (const requirement of contract.complete) {
    assert.ok(delivered.includes(requirement));
    assert.ok(verifyPrompt.includes(`- ${requirement}`));
  }
  assert.match(verifyPrompt, /deeply investigated to its root cause and reproduced where practical before framing options or implementing a change/);
  assert.match(verifyPrompt, /observed evidence, the root cause or any remaining uncertainty, and practical options with their tradeoffs \(including a remove, simplify, or avoid path when warranted alongside targeted fixes\)/);
  assert.match(verifyPrompt, /asked which path to take through request_input and has answered before implementing the chosen path/);
  assert.match(verifyPrompt, /chosen path is implemented/);
  for (const action of contract.deferred) {
    assert.ok(delivered.includes(action.imperative));
    assert.ok(verifyPrompt.includes(`- ${action.noun}`));
  }
});

test("kindMissionMcpRequirement requires request_input for bugfix while leaving ship unchanged", () => {
  assert.deepEqual(kindMissionMcpRequirement(mkTask({ kind: "bugfix" }), null)?.tools, ["request_input"]);
  assert.deepEqual(
    kindMissionMcpRequirement(mkTask({ kind: "bugfix" }), { tools: ["report_status"] })?.tools,
    ["report_status", "request_input"],
  );
  assert.equal(kindMissionMcpRequirement(mkTask({ kind: "ship" }), null), null);
  assert.equal(kindMissionMcpRequirement(mkTask({ kind: "document" }), null), null);
});

test("fresh bugfix dispatch delivers bugfix guidance and request_input requirement across supported agents", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: true });
  setHarnessesConfig({
    sessionRuntime: { claude: "sdk", codex: "sdk", pi: "sdk", gemini: "sdk" },
  });

  const agents: readonly AgentType[] = ["claude", "codex", "pi", "gemini"];
  for (const agent of agents) {
    const repo = seedRepo(`bugfix-dispatch-${agent}`);
    const registry = new Registry();
    const id = `task-bugfix-${agent}`;
    const intent = `Fix ${agent} retry timeout bug`;
    registry.upsertTask(
      mkTask({ id, kind: "bugfix", agent, status: "dispatching", repoRoot: repo, intent }),
    );
    const supervisor = fakeSupervisor(registry);
    let verifiedTools: readonly string[] = [];
    let verifiedCalled = false;

    await new Dispatcher(registry, async () => {}, {
      supervisor,
      piExtensionInstalled: async () => true,
      missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
      verifyMissionMcpTools: async (tools) => {
        verifiedCalled = true;
        verifiedTools = tools;
        return { ok: true as const };
      },
    }).dispatch(id);

    const task = registry.getTask(id)!;
    assert.equal(task.status, "running", `${agent} dispatch failed: ${task.error ?? "unknown"}`);
    assert.equal(supervisor.starts.length, 1);
    assertBugfixGuidance(supervisor.starts[0]!.prompt, intent);
    if (agent === "pi") {
      assert.equal(verifiedCalled, false, "Pi uses its installed extension rather than an MCP descriptor");
    } else {
      assert.ok(verifiedTools.includes("request_input"), `${agent} launch must verify request_input`);
      assert.ok(supervisor.starts[0]!.mcp, `${agent} launch must carry Mission MCP`);
    }
  }
});

test("fresh terminal dispatch injects bugfix guidance for claude and codex and passes it in Pi launch args", async () => {
  setHarnessesConfig({
    sessionRuntime: { claude: "terminal", codex: "terminal", pi: "terminal" },
  });

  for (const agent of ["claude", "codex", "pi"] as const) {
    const repo = seedRepo(`bugfix-terminal-${agent}`);
    const registry = new Registry();
    const id = `task-term-bugfix-${agent}`;
    const intent = `Fix terminal ${agent} crash`;
    registry.upsertTask(
      mkTask({ id, kind: "bugfix", agent, status: "dispatching", repoRoot: repo, intent }),
    );
    let verifiedTools: readonly string[] = [];
    const capturedPiArgs: string[] = [];
    let capturedPrompt = "";
    const paneId = `%${agent === "claude" ? 11 : 12}`;
    let spawnedCwd = repo;

    await new Dispatcher(registry, async () => {}, {
      piExtensionInstalled: async () => true,
      readCodexTerminalConfig: async () => ({
        config: {
          mcp_servers: { "mission-control": { default_tools_approval_mode: "approve" } },
        },
        layers: [],
      }),
      verifyMissionMcpTools: async (tools) => {
        verifiedTools = tools;
        return { ok: true as const };
      },
      spawn: async (_label, _short, cwd, _bin, args) => {
        spawnedCwd = cwd;
        if (agent === "pi") {
          capturedPiArgs.push(...(args ?? []));
          throw new Error("captured pi args");
        }
        const terminal = mkMuxHandle({ paneId, sessionName: `${agent}-sess` });
        registry.applyDiscovery([{
          syntheticId: `term-${agent}`,
          agent,
          name: `${agent}-sess`,
          nameSource: "process",
          cwd,
          gitBranch: "main",
          gitRoot: cwd,
          repoRoot: repo,
          pid: 123,
          tty: "ttys9",
          terminals: [terminal],
          startedAt: Date.now(),
        }]);
        registry.applyHook({
          agent,
          event: "SessionStart",
          sessionId: `native-${id}`,
          cwd,
          transcriptPath: null,
          env: { tmuxPane: paneId },
        });
        return {
          homeName: `${agent}-sess`,
          homeBackend: "tmux",
          terminalResourceId: innermostTerminalResourceId({ terminals: [terminal] }),
        };
      },
      inject: async (_session, prompt) => {
        capturedPrompt = prompt;
        registry.applyHook({
          agent,
          event: "UserPromptSubmit",
          sessionId: `native-${id}`,
          cwd: spawnedCwd,
          transcriptPath: null,
          env: { tmuxPane: paneId },
          prompt,
        });
        return { ok: true, pasted: true, submitVerified: true };
      },
    }).dispatch(id);

    assert.ok(verifiedTools.includes("request_input"), `${agent} terminal dispatch must verify request_input`);
    if (agent === "pi") {
      const piLaunchPrompt = capturedPiArgs.find((arg) => arg.includes(intent));
      assert.ok(piLaunchPrompt, "Pi terminal argv carries turn one");
      assertBugfixGuidance(piLaunchPrompt, intent);
    } else {
      assert.equal(registry.getTask(id)?.status, "running", registry.getTask(id)?.error ?? "");
      assert.ok(capturedPrompt.length > 0, `${agent} terminal dispatch must inject turn one`);
      assertBugfixGuidance(capturedPrompt, intent);
    }
  }
});

test("bugfix with Grill me first delivers Grill first, then bugfix guidance, and requires both tools", () => {
  const task = mkTask({ kind: "bugfix", grillFirst: true, intent: "Fix flaky reconnect" });
  const delivered = withTaskKindContract(task, task.intent, {
    grillFirst: { invocation: "/grill", instruction: "Run grill interview." },
  });
  const grillIdx = delivered.indexOf(GRILL_FIRST_HEADING);
  const bugfixIdx = delivered.indexOf("## Bug fix task");
  const handoffIdx = delivered.indexOf("## Bug fix task completion handoff");
  assert.ok(grillIdx > 0 && bugfixIdx > grillIdx && handoffIdx > bugfixIdx);
  const tools = kindMissionMcpRequirement(task, null)?.tools ?? [];
  assert.ok(tools.includes("request_input"));
  assert.ok(tools.includes("request_plan_decisions"));
});

test("Pi bugfix task preparation refuses when Pi extension is unavailable without creating a worktree", async () => {
  const fixture = mkOriginAndClone("bugfix-pi-prep-");
  cleanupRoots.push(fixture.root);
  const before = gitIn(fixture.clone, "worktree", "list", "--porcelain");
  const result = await prepareTaskRepositories({
    primary: fixture.clone,
    extras: [],
    agent: "pi",
    kind: "bugfix",
    shortNameSelectors: "none",
  });
  assert.equal(result.ok, false);
  if (result.ok) assert.fail("Pi bugfix must be refused when extension is missing");
  assert.equal(result.status, 400);
  assert.match(result.error, /integration for Pi is not installed/);
  assert.equal(gitIn(fixture.clone, "worktree", "list", "--porcelain"), before);
  assert.equal(existsSync(join(home, "worktrees")), false);
});

test("assigning a backlog bugfix task verifies request_input before reset and delivers bugfix guidance", async () => {
  const fixture = mkOriginAndClone("bugfix-assign-");
  cleanupRoots.push(fixture.root);
  const r = new Registry();
  const disc: DiscoveredSession = {
    syntheticId: "sid-bugfix",
    agent: "claude",
    name: "agent",
    nameSource: "process",
    cwd: fixture.clone,
    gitBranch: "main",
    gitRoot: fixture.clone,
    repoRoot: fixture.clone,
    pid: 42,
    tty: "ttys4",
    terminals: [],
    startedAt: 1000,
  };
  r.applyDiscovery([disc]);
  r.applyHook({
    agent: "claude",
    sessionId: "agent-bugfix-1",
    cwd: fixture.clone,
    transcriptPath: null,
    env: {},
    event: "Stop",
    ts: Date.now(),
  });
  const tasks = new TaskManager(r);
  const cleanReset = async (): Promise<ResetResult> => ({
    ok: true,
    cleared: true,
    workIdentityReady: true,
    detached: false,
    error: null,
    root: fixture.clone,
  });

  // Missing MCP server refuses before reset.
  r.upsertTask(mkTask({ id: "t-bug-refuse", kind: "bugfix", status: "backlog", repoRoot: fixture.clone, intent: "Fix login timeout" }));
  let resetCalled = false;
  const refused = await tasks.assign("t-bug-refuse", disc.syntheticId, {
    paneReady: async () => ({ ok: true }),
    confirmReset: true,
    missionMcpDescriptor: async () => null,
    reset: async () => {
      resetCalled = true;
      return cleanReset();
    },
  });
  assert.equal(refused.ok, false);
  assert.equal(resetCalled, false, "must refuse before resetting the checkout");
  assert.match(refused.error ?? "", /bugfix task.*MCP server is not built/);

  // Running session whose MCP bundle lacks request_input refuses before reset or injection.
  r.upsertTask(mkTask({ id: "t-bug-unverified", kind: "bugfix", status: "backlog", repoRoot: fixture.clone, intent: "Fix login timeout" }));
  let staleCheckedTools: readonly string[] = [];
  let staleResetCalled = false;
  let staleInjectCalled = false;
  const staleReason = "the running MCP bundle does not publish request_input";
  const staleRefused = await tasks.assign("t-bug-unverified", disc.syntheticId, {
    paneReady: async () => ({ ok: true }),
    confirmReset: true,
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpToolsForRunningSession: async (tools) => {
      staleCheckedTools = tools;
      return { ok: false as const, reason: staleReason };
    },
    reset: async () => {
      staleResetCalled = true;
      return cleanReset();
    },
    inject: async () => {
      staleInjectCalled = true;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  assert.equal(staleRefused.ok, false);
  assert.deepEqual([...staleCheckedTools], ["request_input"]);
  assert.equal(
    staleRefused.error,
    `this is a bugfix task, and ${staleReason}, so the agent could not ask the operator which fix path to take`,
  );
  assert.equal(staleResetCalled, false, "must refuse before resetting the checkout when request_input is missing");
  assert.equal(staleInjectCalled, false, "must not inject the prompt when request_input is missing");

  // Bugfix assignment with workflow evidence enabled still reports the bugfix decision capability when rejected.
  tasks.registerWorkflowEvidenceEligibility((task) => task.workflowId !== null);
  r.upsertTask(mkTask({
    id: "t-bug-workflow-unverified",
    kind: "bugfix",
    status: "backlog",
    repoRoot: fixture.clone,
    workflowId: "builtin-workflow:bug-fix-review",
    intent: "Fix login timeout",
  }));
  let wfCheckedTools: readonly string[] = [];
  let wfResetCalled = false;
  let wfInjectCalled = false;
  const wfRefused = await tasks.assign("t-bug-workflow-unverified", disc.syntheticId, {
    paneReady: async () => ({ ok: true }),
    confirmReset: true,
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpToolsForRunningSession: async (tools) => {
      wfCheckedTools = tools;
      return { ok: false as const, reason: staleReason };
    },
    reset: async () => {
      wfResetCalled = true;
      return cleanReset();
    },
    inject: async () => {
      wfInjectCalled = true;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  assert.equal(wfRefused.ok, false);
  assert.equal(wfRefused.scope, "task");
  assert.deepEqual([...wfCheckedTools], ["request_input", "submit_workflow_evidence"]);
  assert.equal(
    wfRefused.error,
    `this is a bugfix task with a workflow that accepts evidence, and ${staleReason}, so the agent could not ask the operator which fix path to take or register workflow evidence`,
  );
  assert.equal(wfResetCalled, false, "must refuse before reset when workflow-enabled bugfix lacks request_input");
  assert.equal(wfInjectCalled, false, "must not inject prompt when workflow-enabled bugfix lacks request_input");
  tasks.registerWorkflowEvidenceEligibility(() => false);

  // Rebuilt-after-start refusal is session-scoped so Foreman parks the stale session and tries another target.
  r.upsertTask(mkTask({
    id: "t-bug-stale-session",
    kind: "bugfix",
    status: "backlog",
    repoRoot: fixture.clone,
    intent: "Fix login timeout",
  }));
  const staleSessionRefused = await tasks.assign("t-bug-stale-session", disc.syntheticId, {
    paneReady: async () => ({ ok: true }),
    confirmReset: true,
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpToolsForRunningSession: async () => ({
      ok: false as const,
      cause: "stale-session" as const,
      reason: "Mission Control's MCP server was rebuilt after this agent started",
    }),
    reset: cleanReset,
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  assert.equal(staleSessionRefused.ok, false);
  assert.equal(staleSessionRefused.scope, "session");

  // Healthy MCP server checks request_input and delivers bugfix guidance.
  r.upsertTask(mkTask({ id: "t-bug-ok", kind: "bugfix", status: "backlog", repoRoot: fixture.clone, intent: "Fix login timeout" }));
  let checkedTools: readonly string[] = [];
  let typedPrompt: string | null = null;
  const okRes = await tasks.assign("t-bug-ok", disc.syntheticId, {
    paneReady: async () => ({ ok: true }),
    confirmReset: true,
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpToolsForRunningSession: async (tools) => {
      checkedTools = tools;
      return { ok: true as const };
    },
    reset: cleanReset,
    inject: async (_session, prompt) => {
      typedPrompt = prompt;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  assert.equal(okRes.ok, true, okRes.error);
  assert.deepEqual([...checkedTools], ["request_input"]);
  assert.ok(typedPrompt !== null);
  assertBugfixGuidance(typedPrompt, "Fix login timeout");
});

test("assigning a backlog bugfix task to a Pi session checks the installed extension instead of the daemon MCP bundle", async () => {
  const fixture = mkOriginAndClone("bugfix-assign-pi-");
  cleanupRoots.push(fixture.root);
  const r = new Registry();
  let extensionAvailable = false;
  const tasks = new TaskManager(r, undefined, undefined, undefined, undefined, {
    missionTools: async () =>
      extensionAvailable
        ? { available: true, reason: null }
        : { available: false, reason: "Pi extension is not installed" },
  });
  const piSession: DiscoveredSession = {
    syntheticId: "sid-bugfix-pi",
    agent: "pi",
    name: "pi-worker",
    nameSource: "process",
    cwd: fixture.clone,
    gitBranch: "main",
    gitRoot: fixture.clone,
    repoRoot: fixture.clone,
    pid: 23456,
    tty: "ttys5",
    terminals: [],
    startedAt: 1000,
  };
  r.applyDiscovery([piSession]);
  r.applyHook({
    agent: "pi",
    sessionId: "agent-bugfix-pi-1",
    cwd: fixture.clone,
    transcriptPath: null,
    env: {},
    event: "Stop",
    ts: Date.now(),
  });
  const cleanReset = async (): Promise<ResetResult> => ({
    ok: true,
    cleared: true,
    workIdentityReady: true,
    detached: false,
    error: null,
    root: fixture.clone,
  });

  r.upsertTask(mkTask({ id: "t-bug-pi-missing", kind: "bugfix", agent: "pi", status: "backlog", repoRoot: fixture.clone, intent: "Fix Pi retry bug" }));
  let resetCalled = false;
  const refused = await tasks.assign("t-bug-pi-missing", piSession.syntheticId, {
    paneReady: async () => ({ ok: true }),
    confirmReset: true,
    missionMcpDescriptor: async () => null,
    reset: async () => {
      resetCalled = true;
      return cleanReset();
    },
    inject: async () => ({ ok: true, pasted: true, submitVerified: true }),
  });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /Pi extension is not installed/);
  assert.equal(resetCalled, false, "must refuse Pi bugfix assignment before reset when extension is unavailable");

  extensionAvailable = true;
  let piTypedPrompt: string | null = null;
  const accepted = await tasks.assign("t-bug-pi-missing", piSession.syntheticId, {
    paneReady: async () => ({ ok: true }),
    confirmReset: true,
    missionMcpDescriptor: async () => null,
    reset: cleanReset,
    inject: async (_session, prompt) => {
      piTypedPrompt = prompt;
      return { ok: true, pasted: true, submitVerified: true };
    },
  });
  assert.equal(accepted.ok, true, accepted.error);
  assert.ok(piTypedPrompt !== null);
  assertBugfixGuidance(piTypedPrompt, "Fix Pi retry bug");
});

test("scripted bugfix SDK session invokes request_input via Mission MCP, waits on receipt, resumes from operator choice, and implements and verifies that option", async (t) => {
  const repo = join(home, "bugfix-e2e-decision-repo");
  seedGitRepo(repo, {
    branch: "main",
    files: {
      "retry.mjs": "export function shouldRetry(status) {\n  return status === 502;\n}\n",
      "retry.test.mjs": [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { shouldRetry } from "./retry.mjs";',
        "",
        'test("retries 502 and 503 without retrying 500", () => {',
        "  assert.equal(shouldRetry(502), true);",
        '  assert.equal(shouldRetry(503), true, "expected HTTP 503 to be retried");',
        "  assert.equal(shouldRetry(500), false);",
        "});",
        "",
      ].join("\n"),
    },
  });

  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const tasks = new TaskManager(registry);
  const queues = new QueueManager(registry);
  const token = ensureToken();
  let appFetch: (request: Request) => Response | Promise<Response> = () => new Response(null, { status: 503 });
  const httpServer = serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => appFetch(req) });
  t.after(() => {
    httpServer.close();
  });
  await new Promise<void>((resolve) => (httpServer.listening ? resolve() : httpServer.once("listening", resolve)));
  const address = httpServer.address();
  assert.ok(address && typeof address !== "string");

  const mcpServerSource = fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url));
  const tsxLoader = import.meta.resolve("tsx");
  const liveMcpDescriptor = (cwd?: string) => ({
    serverName: "mission-control",
    command: process.execPath,
    args: ["--import", tsxLoader, mcpServerSource],
    env: {
      ...process.env,
      MISSION_HOME: home,
      HARNESS_HOME: home,
      MISSION_PORT: String(address.port),
      MISSION_API_TOKEN: token,
      ...(cwd ? { PWD: cwd } : {}),
    } as Record<string, string>,
  });

  const supervisor = new SdkSupervisor(registry, {
    missionMcpDescriptor: async (cwd) => liveMcpDescriptor(cwd),
  });
  const pendingTurns = new PendingTurnManager(registry, supervisor, { idleSettleMs: 10 });
  pendingTurns.start();
  reviews.startContinuationRecovery((review, text, kind) =>
    pendingTurns.submitReviewContinuation(review.id, review.sessionId, text, kind).ok,
  );
  const app = buildApp({ registry, reviews, tasks, queues, sdkSessions: supervisor, pendingTurns });
  appFetch = (req) => app.fetch(req);
  const authedHeaders = {
    host: `127.0.0.1:${address.port}`,
    "content-type": "application/json",
    "x-harness-token": token,
  };

  const minimalOption = "Add 503 to shouldRetry (minimal fix)";
  const broadOption = "Retry all 5xx statuses (broad fix)";
  const parseContinuationSelection = (text: string): { answerSection: string; selected: string } => {
    const match = text.match(
      /\n\nYou said you would do meanwhile:[^\n]*\n\n([\s\S]+?)\n\nReconcile any work or assumptions made meanwhile/,
    );
    assert.ok(match, `continuation missing answer section:\n${text}`);
    const answerSection = match[1]!;
    const selections = [...answerSection.matchAll(/^\s*→\s*(.+)$/gm)].map((entry) => entry[1]!.trim());
    assert.equal(
      selections.length,
      1,
      `continuation answer section must name exactly one selected option, got ${JSON.stringify(selections)} in:\n${answerSection}`,
    );
    return { answerSection, selected: selections[0]! };
  };
  const runRegressionIn = (dir: string) => {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    try {
      const stdout = execFileSync(process.execPath, ["--test", "retry.test.mjs"], {
        cwd: dir,
        env: childEnv,
        encoding: "utf8",
      });
      return { ok: true as const, output: stdout };
    } catch (error) {
      const failed = error as { status?: number; stdout?: string; stderr?: string };
      return { ok: false as const, status: failed.status ?? 1, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
    }
  };

  // Scripted Claude SDK agent fixture:
  // Turn 1: reproduces the HTTP 503 failure, invokes the real `request_input` tool via Mission Control's stdio MCP server, receives the async receipt, and idles without editing files.
  // Turn 2: receives the operator's answer through PendingTurnManager -> SdkSupervisor.send, applies ONLY the chosen option, and verifies it.
  type SdkEvent = import("../src/server/harness/types.ts").SdkEvent;
  const fixtureState: {
    turnOnePrompt: string | null;
    baselineCheck: { ok: boolean; output: string } | null;
    toolIsError: boolean | null;
    toolReceipt: string | null;
    resumedTexts: string[];
    appliedOption: string | null;
    postFixCheck: { ok: boolean; output: string } | null;
    turnOneDone: Promise<void>;
    turnTwoDone: Promise<void>;
    turnOneError: unknown;
    turnTwoError: unknown;
  } = {
    turnOnePrompt: null,
    baselineCheck: null,
    toolIsError: null,
    toolReceipt: null,
    resumedTexts: [],
    appliedOption: null,
    postFixCheck: null,
    turnOneDone: Promise.resolve(),
    turnTwoDone: Promise.resolve(),
    turnOneError: null,
    turnTwoError: null,
  };

  let resolveTurnOne!: () => void;
  let resolveTurnTwo!: () => void;
  fixtureState.turnOneDone = new Promise<void>((resolve) => { resolveTurnOne = resolve; });
  fixtureState.turnTwoDone = new Promise<void>((resolve) => { resolveTurnTwo = resolve; });
  const waitForTurn = async (promise: Promise<void>, timeoutMs: number, message: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const realClaudeSdk = HARNESSES.claude.sdk;
  let activeSessionId: string | null = null;
  HARNESSES.claude.sdk = {
    answersRequests: true,
    async launch(opts) {
      fixtureState.turnOnePrompt = opts.prompt;
      const queue: SdkEvent[] = [];
      let wake: (() => void) | null = null;
      let closed = false;
      const push = (event: SdkEvent) => {
        if (closed) return;
        queue.push(event);
        wake?.();
        wake = null;
      };
      const events = (async function* () {
        while (!closed || queue.length > 0) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => { wake = resolve; });
            continue;
          }
          yield queue.shift()!;
        }
      })();

      void (async () => {
        const mcpClient = new Client({ name: "scripted-bugfix-session", version: "1" });
        try {
          push({
            kind: "bound",
            agentSessionId: "scripted-bugfix-agent-1",
            transcriptPath: null,
            modelId: "scripted-claude",
            pid: null,
          });
          push({ kind: "state", state: "working", activity: "investigating bug" });

          fixtureState.baselineCheck = runRegressionIn(opts.cwd);

          assert.ok(opts.mcp, "SdkSupervisor must pass Mission MCP descriptor to the launched session");
          const boundSessionId = opts.mcp.env.MISSION_SESSION_ID;
          assert.ok(boundSessionId, "SdkSupervisor must bind MISSION_SESSION_ID into the session's MCP env");
          for (let i = 0; i < 50 && !registry.getSession(boundSessionId); i++) {
            await new Promise<void>((resolve) => setTimeout(resolve, 5));
          }

          await mcpClient.connect(new StdioClientTransport({
            command: opts.mcp.command,
            args: opts.mcp.args,
            env: opts.mcp.env,
            stderr: "inherit",
          }));

          const toolResult = await mcpClient.callTool({
            name: "request_input",
            arguments: {
              question: "Which fix path should we take for the HTTP 503 retry defect?",
              context: [
                "### Evidence",
                "- `node --test retry.test.mjs` failed on `shouldRetry(503)` returning `false`.",
                "",
                "### Root cause and uncertainty",
                "- `retry.mjs` returns `status === 502` and omits `503`. Confirm whether `500` should stay non-retryable.",
              ].join("\n"),
              options: [
                {
                  label: broadOption,
                  detail: "Covers 504 too, but would also retry non-idempotent 500 failures.",
                },
                {
                  label: minimalOption,
                  detail: "Fixes 503 while keeping 500 non-retryable; smallest behavior change.",
                },
              ],
              meanwhile: "Holding implementation until you choose a fix path.",
            },
          });
          fixtureState.toolIsError = Boolean(toolResult.isError);
          fixtureState.toolReceipt = (toolResult.content as { type: string; text: string }[])
            .map((item) => item.text)
            .join("\n");

          // Async receipt received from request_input: end turn 1 idle without editing any files.
          push({ kind: "turn_done", usage: null });
          push({ kind: "state", state: "idle", activity: null });
        } catch (error) {
          fixtureState.turnOneError = error;
        } finally {
          await mcpClient.close().catch((error) => {
            console.error("[bugfix-task.test] failed to close MCP client during teardown:", error);
            if (!fixtureState.turnOneError) fixtureState.turnOneError = error;
          });
          resolveTurnOne();
        }
      })();

      const handleTurnTwo = async (input: { text: string }) => {
        try {
          fixtureState.resumedTexts.push(input.text);
          push({ kind: "state", state: "working", activity: "implementing chosen fix" });
          const { selected } = parseContinuationSelection(input.text);
          if (selected === minimalOption) {
            fixtureState.appliedOption = minimalOption;
            writeFileSync(
              join(opts.cwd, "retry.mjs"),
              "export function shouldRetry(status) {\n  return status === 502 || status === 503;\n}\n",
            );
          } else if (selected === broadOption) {
            fixtureState.appliedOption = broadOption;
            writeFileSync(
              join(opts.cwd, "retry.mjs"),
              "export function shouldRetry(status) {\n  return status >= 500 && status < 600;\n}\n",
            );
          } else {
            throw new Error(`unexpected selected option in continuation: ${selected}`);
          }
          fixtureState.postFixCheck = runRegressionIn(opts.cwd);
          push({ kind: "turn_done", usage: null });
          push({ kind: "state", state: "idle", activity: null });
          return "started" as const;
        } catch (error) {
          fixtureState.turnTwoError = error;
          throw error;
        } finally {
          resolveTurnTwo();
        }
      };

      return {
        acceptedPromptFingerprint: null,
        events,
        send: handleTurnTwo,
        sendIfIdle: handleTurnTwo,
        async interrupt() {},
        async answer() {},
        setPermissionMode: null,
        setEffort: null,
        setModel: null,
        clearContext: null,
        async stop() {
          closed = true;
          wake?.();
          wake = null;
        },
      };
    },
  };

  try {
    const taskId = "task-bugfix-decision-flow";
    const intent = "Fix shouldRetry dropping HTTP 503 responses";
    registry.upsertTask(
      mkTask({ id: taskId, kind: "bugfix", agent: "claude", status: "dispatching", repoRoot: repo, intent }),
    );

    // Real Dispatcher verifies request_input against the live Mission MCP server before launching.
    await new Dispatcher(registry, async () => {}, {
      supervisor,
      missionMcpDescriptor: async (cwd) => liveMcpDescriptor(cwd),
    }).dispatch(taskId);

    const dispatchedTask = registry.getTask(taskId)!;
    assert.equal(dispatchedTask.status, "running", dispatchedTask.error ?? "");
    const worktree = dispatchedTask.worktreePath!;
    activeSessionId = dispatchedTask.sessionId!;

    // Wait for scripted Turn 1 to finish reproducing and invoking request_input, and for SdkSupervisor to apply the idle event.
    await waitForTurn(
      fixtureState.turnOneDone,
      30_000,
      "scripted bugfix Turn 1 did not finish invoking request_input within 30s",
    );
    if (fixtureState.turnOneError) throw fixtureState.turnOneError;
    for (let i = 0; i < 50 && registry.getSession(activeSessionId)?.state !== "idle"; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(fixtureState.turnOnePrompt !== null);
    assertBugfixGuidance(fixtureState.turnOnePrompt, intent);
    assert.equal(fixtureState.baselineCheck?.ok, false, "scripted session must reproduce baseline 503 failure");
    assert.match(
      fixtureState.baselineCheck?.output ?? "",
      /expected HTTP 503 to be retried/,
      "baseline failure must be the specific HTTP 503 assertion, not an unrelated error",
    );
    assert.equal(fixtureState.toolIsError, false, `request_input tool call failed: ${fixtureState.toolReceipt}`);

    // Pending state: real request_input tool created the pending review and returned its receipt; worktree stays clean.
    const pendingReviews = registry.pendingReviews(activeSessionId);
    assert.equal(pendingReviews.length, 1, "request_input tool must create one pending review for the session");
    const pendingReview = pendingReviews[0]!;
    assert.equal(pendingReview.status, "pending");
    assert.equal(pendingReview.waitMode, "message");
    assert.equal(fixtureState.toolReceipt, asyncInputReceipt({ id: pendingReview.id }));
    assert.match(pendingReview.body, /Evidence/);
    assert.match(pendingReview.body, /Root cause and uncertainty/);
    assert.deepEqual(
      pendingReview.decisions?.[0]?.options.map((option) => option.label),
      [broadOption, minimalOption],
    );
    const waitingSession = registry.getSession(activeSessionId)!;
    assert.equal(waitingSession.openQuestions, 1);
    assert.equal(reportBucket(waitingSession), "needs-you");
    assert.equal(gitIn(worktree, "status", "--porcelain"), "", "worktree must stay clean while decision is pending");

    // Operator selects the second (unmarked) minimal option by label through Mission Control; PendingTurnManager resumes the waiting SDK session.
    const selectedOption = pendingReview.decisions![0]!.options.find((option) => option.label === minimalOption);
    assert.ok(selectedOption, "minimal option must be present in pending review decisions");
    const selections = [{ decisionId: "q", selected: [selectedOption.id], other: null, chat: false }];
    const formattedAnswer = formatResponse(pendingReview.decisions!, selections, "Answer:");
    const resolveRes = await app.request(`/api/reviews/${pendingReview.id}/resolve`, {
      method: "POST",
      // The operator answers from the dashboard; the machine token is not the operator.
      headers: { host: authedHeaders.host, "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({
        action: "answer",
        by: "human",
        response: formattedAnswer,
        selections,
      }),
    });
    assert.equal(resolveRes.status, 200, await resolveRes.clone().text());

    // Wait for PendingTurnManager -> SdkSupervisor.send -> scripted Turn 2 to implement and verify the chosen option.
    await waitForTurn(
      fixtureState.turnTwoDone,
      15_000,
      "waiting bugfix session did not receive the operator's continuation answer within 15s",
    );
    if (fixtureState.turnTwoError) throw fixtureState.turnTwoError;
    assert.equal(registry.getReview(pendingReview.id)?.status, "answered");
    assert.equal(registry.getSession(activeSessionId)?.openQuestions, 0);
    assert.equal(fixtureState.resumedTexts.length, 1, "waiting session must be resumed once with the operator's answer");
    const parsedContinuation = parseContinuationSelection(fixtureState.resumedTexts[0]!);
    assert.equal(parsedContinuation.selected, minimalOption);
    assert.equal(
      parsedContinuation.answerSection.includes(broadOption),
      false,
      "continuation answer section must identify only the selected option",
    );
    assert.equal(fixtureState.appliedOption, minimalOption);
    assert.equal(
      fixtureState.postFixCheck?.ok,
      true,
      `resumed session's regression check should pass:\n${fixtureState.postFixCheck?.output ?? ""}`,
    );
    assert.match(gitIn(worktree, "diff", "--", "retry.mjs"), /status === 502 \|\| status === 503/);
  } finally {
    pendingTurns.stop();
    if (activeSessionId) await supervisor.stop(activeSessionId);
    HARNESSES.claude.sdk = realClaudeSdk;
  }
});

test("non-bugfix task kinds omit the bugfix task heading", () => {
  const nonBugfixKinds: readonly TaskKind[] = ["ship", "document", "scout", "chat", "pipeline", "resident"];
  for (const kind of nonBugfixKinds) {
    const prompt = withTaskKindContract(mkTask({ kind }), `Do ${kind} work`);
    assert.doesNotMatch(prompt, /## Bug fix task/, `${kind} must not receive bugfix guidance`);
  }
});
