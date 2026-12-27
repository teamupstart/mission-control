import { reserveWorktreeCleanup } from "../src/server/worktrees/use-reservation.ts";
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { writeMcpFixture } from "./helpers/mcp-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: which of two completely different things a dispatch launches.
//
// The branch is ONE line in `Dispatcher.dispatch`, after provisioning, and everything about
// its correctness is invisible in the happy path: with the toggle off - which is every
// installation until an operator turns it on - the terminal path must be byte-identical to
// what it always was, and with the toggle on there must be NO terminal home, no discovery
// wait, no readiness hedge and no pasted prompt. Silently taking the other path is a
// session whose whole behaviour (where its questions appear, whether it survives a restart,
// whether Focus does anything) is not what the operator asked for, with nothing saying so.
//
// A real git repo and a real worktree, so the branch is reached the way a dispatch reaches
// it - the SDK spec and the supervisor are the only things faked.

const home = tempDir("mission-dispatch-runtime-");
process.env.HARNESS_HOME = home;
// A binary that exists, so bin resolution can never be what fails here.
process.env.MISSION_CLAUDE_BIN = "/bin/echo";
process.env.MISSION_CODEX_BIN = "/bin/echo";
process.env.MISSION_CODEX_HOOK = join(home, "codex-hook.mjs");
writeFileSync(process.env.MISSION_CODEX_HOOK, "// Launch fixture.\n");
process.env.MISSION_PI_BIN = "/bin/echo";
process.env.MISSION_AGY_BIN = "/bin/echo";
// No MCP bundle, which is what lets the terminal case below refuse a dispatch that
// REQUIRES our tools - and refuse it while assembling the argv, before it would open a
// terminal home. That matters more than it looks: a test that let the terminal path reach
// its spawn would create a real tmux session on the developer's machine and start asking
// `heldHomeNames` about sibling worktrees' live agents. Pointed at a path rather than
// unset, because a built checkout HAS the bundle and the test would otherwise pass or fail
// depending on whether `npm run build` had been run.
// A stand-in bundle: the ask channel only checks that the path EXISTS, and every
// Claude and Codex launch now requires `request_input`, so a launch with no bundle at all
// is refused. What it publishes is answered by the `verifyMissionMcpTools` stub.
process.env.MISSION_MCP_SERVER = join(home, "server.mjs");
writeFileSync(process.env.MISSION_MCP_SERVER, "// not executed by this test\n");
/** The Mission Control MCP server every Claude and Codex launch is now handed. */
const MISSION_DESCRIPTOR = { serverName: "mission-control", command: "/usr/bin/node", args: ["/m.mjs"], env: {} };

const { Registry } = await import("../src/server/registry.ts");
const { Dispatcher } = await import("../src/server/dispatcher.ts");
const { closeDb, openDb, getForemanInvite } = await import("../src/server/db.ts");
const { setHarnessesConfig, resolveDispatchRuntime } = await import("../src/server/harnesses.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { GEMINI_INTEGRATION_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { MISSION_MCP_TOOLS } = await import("../src/server/mission-mcp.ts");
const { withTaskKindContract } = await import("../src/server/task-contract.ts");
const { taskPlanDiscovery } = await import("../src/server/plans/inputs.ts");
const { WorktreeManager } = await import("../src/server/worktrees/manager.ts");
const { HarnessesConfigSchema, TOUR_DEMO_LABEL } = await import("../src/shared/protocol.ts");
const { VOICE_PRACTICE_LABEL, VOICE_PRACTICE_TITLES, voicePracticeIntent } = await import("../src/shared/voice-practice.ts");
const { applySkillsConfig } = await import("../src/server/skills/config.ts");
const { SessionActionManager } = await import("../src/server/workflows/session-actions.ts");
const { GRILL_SESSION_ACTION_ID } = await import("../src/server/workflows/builtin-session-actions.ts");
const { GRILL_FIRST_HEADING } = await import("../src/server/grill-first.ts");
const { HARNESS_CAPABILITIES, resolveSessionRuntime } = await import(
  "../src/shared/harness-capabilities.ts"
);

type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  delete process.env.MISSION_CLAUDE_BIN;
  delete process.env.MISSION_CODEX_BIN;
  delete process.env.MISSION_PI_BIN;
  delete process.env.MISSION_AGY_BIN;
  delete process.env.MISSION_MCP_SERVER;
});

beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
});

/** A repo a worktree can actually be cut from. */
function seedRepo(name: string): string {
  const repo = join(home, name);
  seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });
  return repo;
}

/** Records what the dispatcher asked the supervisor for, and answers with a card. */
function fakeSupervisor(registry: InstanceType<typeof Registry>) {
  const starts: Parameters<SdkSupervisor["start"]>[0][] = [];
  const stopped: string[] = [];
  const supervisor = {
    starts,
    stopped,
    async start(input: Parameters<SdkSupervisor["start"]>[0]) {
      starts.push(input);
      const session = registry.registerSdkSession({
        id: `sdk:${starts.length}`,
        agent: input.agent,
        name: input.name,
        cwd: input.cwd,
      });
      return { ...session, acceptedPromptFingerprint: null };
    },
    async stop(id: string): Promise<void> {
      stopped.push(id);
    },
    taskLiveness: () => null,
  };
  return supervisor as typeof supervisor & SdkSupervisor;
}

test("the resolver reads the stored choice, and falls back rather than guessing", () => {
  assert.equal(resolveDispatchRuntime("claude"), "sdk");
  setHarnessesConfig({ sessionRuntime: { claude: "terminal" } });
  assert.equal(resolveDispatchRuntime("claude"), "terminal");
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  assert.equal(resolveDispatchRuntime("claude"), "sdk");
  // A patch merges: turning Claude on must not blank the Codex row the panel never showed.
  setHarnessesConfig({ autoModeOnDispatch: true });
  assert.equal(resolveDispatchRuntime("claude"), "sdk");

  // A value a NEWER build wrote. It must not throw - `getHarnessesConfig` is on the path of
  // every dispatch, and taking out the model and effort defaults over an unreadable runtime
  // would be a far worse failure than ignoring it.
  openDb()
    .prepare(`INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)`)
    .run("harnesses", JSON.stringify({ sessionRuntime: { claude: "quantum" } }));
  assert.equal(resolveDispatchRuntime("claude"), "terminal");

  // Pi's managed driver is REACHED through the stored choice, exactly like the other two.
  // It is not the shipped default (see `DEFAULT_HARNESSES_SESSION_RUNTIMES`), so this is
  // the only way an operator gets it - and a resolver that ignored the toggle would leave
  // the runtime unreachable no matter what the panel showed.
  setHarnessesConfig({ sessionRuntime: { pi: "sdk" } });
  assert.equal(resolveDispatchRuntime("pi"), "sdk");
  setHarnessesConfig({ sessionRuntime: { pi: "terminal" } });
  assert.equal(resolveDispatchRuntime("pi"), "terminal");

});

test("a runtime the harness does not offer still falls back, and says which one", () => {
  // The UNSUPPORTED branch, which no shipped harness can reach any more: all three now
  // declare both runtimes. It still has to work, because it is what a DOWNGRADE reads - a
  // toggle stored while a driver existed, read back by a build that no longer has it, must
  // dispatch into a terminal and SAY so rather than launch something the operator's last
  // instruction did not describe.
  //
  // The capability's `runtimes` PROPERTY is swapped rather than its array mutated, so
  // `HARNESSES.pi.runtimes` - which holds the original array by reference from the spread
  // in the registry - is untouched, and the swap is undone before anything else reads it.
  const capabilities = HARNESS_CAPABILITIES.pi;
  const declared = capabilities.runtimes;
  try {
    capabilities.runtimes = ["terminal"];
    assert.deepEqual(resolveSessionRuntime("pi", "sdk"), {
      runtime: "terminal",
      unknown: null,
      unsupported: "sdk",
    });
    assert.deepEqual(resolveSessionRuntime("pi", "quantum"), {
      runtime: "terminal",
      unknown: "quantum",
      unsupported: null,
    });
  } finally {
    capabilities.runtimes = declared;
  }
  assert.deepEqual(resolveSessionRuntime("pi", "sdk"), {
    runtime: "sdk",
    unknown: null,
    unsupported: null,
  });
});

test("an SDK-only harness resolves missing or unusable choices to its supported runtime", () => {
  const capabilities = HARNESS_CAPABILITIES.pi;
  const declared = capabilities.runtimes;
  capabilities.runtimes = ["sdk"];
  try {
    assert.deepEqual(resolveSessionRuntime("pi", undefined), {
      runtime: "sdk",
      unknown: null,
      unsupported: null,
    });
    assert.deepEqual(resolveSessionRuntime("pi", "quantum"), {
      runtime: "sdk",
      unknown: "quantum",
      unsupported: null,
    });
    assert.deepEqual(resolveSessionRuntime("pi", "terminal"), {
      runtime: "sdk",
      unknown: null,
      unsupported: "terminal",
    });
    assert.deepEqual(resolveSessionRuntime("pi", "sdk"), {
      runtime: "sdk",
      unknown: null,
      unsupported: null,
    });
  } finally {
    capabilities.runtimes = declared;
  }
});

test("a fresh config uses the Agent SDK for harnesses that declare an embedded driver", () => {
  const config = HarnessesConfigSchema.parse({});
  assert.deepEqual(config.sessionRuntime, {
    claude: "sdk",
    codex: "sdk",
    pi: "terminal",
    gemini: "sdk",
    factory: "sdk",
  });
});

test("the dispatcher leaves a task untouched when cleanup holds a checkout", async () => {
  const registry = new Registry();
  const path = join(home, "cleanup-reserved-dispatch");
  const task = mkTask({ id: "cleanup-reserved-dispatch", status: "backlog", worktreePath: path });
  registry.upsertTask(task);
  const before = registry.getTask(task.id);
  const supervisor = fakeSupervisor(registry);
  const dispatcher = new Dispatcher(registry, async () => {}, {
    supervisor,
    resolveBases: async () => assert.fail("cleanup must prevent worktree provisioning"),
  });
  using cleanup = reserveWorktreeCleanup([path]);
  assert.ok(cleanup);
  await dispatcher.dispatch(task.id);
  assert.deepEqual(registry.getTask(task.id), before);
  assert.deepEqual(supervisor.starts, []);
});

test("with both toggles on, Claude and Codex dispatch through the supervisor without a home", async () => {
  const repos = {
    claude: seedRepo("sdk-claude-repo"),
    codex: seedRepo("sdk-codex-repo"),
  };
  setHarnessesConfig({ sessionRuntime: { claude: "sdk", codex: "sdk" } });
  const registry = new Registry();
  for (const agent of ["claude", "codex"] as const) {
    registry.upsertTask(
      mkTask({
        id: `task-sdk-${agent}`,
        status: "dispatching",
        repoRoot: repos[agent],
        title: `Exercise ${agent} SDK dispatch`,
        intent: `run ${agent} through the embedded runtime`,
        agent,
      }),
    );
  }
  const supervisor = fakeSupervisor(registry);
  const dispatcher = new Dispatcher(registry, async () => {}, {
    supervisor,
    // The bundle is not built in a test run, and a dispatch that passes no `missionMcp`
    // requirement is unaffected by its absence.
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpTools: async () => ({ ok: true }),
    // A pane write here would be the defect, not a fixture detail: reaching `injectPrompt`
    // at all means the branch did not take.
    inject: async () => {
      throw new Error("an embedded dispatch must never type at a pane");
    },
  });

  await dispatcher.dispatch("task-sdk-claude");
  await dispatcher.dispatch("task-sdk-codex");

  assert.deepEqual(supervisor.starts.map((start) => start.agent), ["claude", "codex"]);
  for (const agent of ["claude", "codex"] as const) {
    const start = supervisor.starts.find((candidate) => candidate.agent === agent)!;
    const task = registry.getTask(`task-sdk-${agent}`)!;
    // The task's own title, unsanitized: `sessionLabel` cuts a name to a terminal backend's
    // grammar, and there is no terminal here to satisfy.
    assert.equal(start.name, `Exercise ${agent} SDK dispatch`);
    // The exact intent remains turn one's prefix, followed by the same server-owned kind
    // contract that terminal dispatch receives.
    assert.equal(
      start.prompt,
      withTaskKindContract(task, `run ${agent} through the embedded runtime`, { planDiscovery: await taskPlanDiscovery(task) }),
    );
    assert.match(start.prompt, /Check both plan locations/);
    assert.match(start.prompt, /docs\/plans\//);
    assert.match(start.prompt, /local plans /);
    assert.equal(
      start.acceptedGoalPrompt,
      `run ${agent} through the embedded runtime`,
      "the card Goal keeps only the human-authored part of turn one",
    );
    // And the dashboard's projection of turn one, which is a SEPARATE fact from the Goal:
    // the prompt is what the runtime received, byte for byte, and the display text is what
    // a person asked for. Composing one from the other at read time is what would let the
    // conversation drift away from what the agent was really told.
    assert.deepEqual(
      start.launchPresentation,
      {
        prompt: start.prompt,
        displayText: `run ${agent} through the embedded runtime`,
      },
      "the launch presentation carries the delivered prompt and the human request",
    );
    assert.equal(start.taskId, `task-sdk-${agent}`);
    assert.ok(start.cwd.length > 0);

    assert.equal(task.status, "running");
    assert.match(task.sessionId ?? "", /^sdk:/);
    // No terminal home was spawned, so there is no name or pane resource to record.
    assert.equal(task.homeName, null);
    assert.equal(task.terminalResourceId, null);
    assert.ok(task.worktreePath, "provisioning is identical on both paths");
    // An embedded dispatch stores NO Foreman-invite row: the "sdk" grant is implied by
    // the runtime itself, and the dispatcher's terminal-path invite write is never
    // reached (the embedded branch returns before `waitForSessionAtCwd`).
    assert.equal(registry.getSession(task.sessionId!)?.foremanInvite, "sdk");
    assert.equal(getForemanInvite(task.sessionId!), undefined);
  }
});

test("with both toggles off, Claude and Codex stay on the terminal branch", async () => {
  const registry = new Registry();
  for (const agent of ["claude", "codex"] as const) {
    registry.upsertTask(
      mkTask({
        id: `task-term-${agent}`,
        status: "dispatching",
        repoRoot: seedRepo(`terminal-${agent}-repo`),
        agent,
      }),
    );
  }
  const supervisor = fakeSupervisor(registry);
  const worktrees = new WorktreeManager(undefined, {
    // Native allocation precedes the runtime fork and has separate coverage. Keep this
    // branch test on a real disposable Git worktree so it reaches the behavior under test.
    resolvePolicy: () => ({ enabled: false, maxSlots: 1, setupArgv: null }),
  });
  const dispatcher = new Dispatcher(registry, async () => {}, { supervisor, worktrees });

  // Required Mission MCP tools the bundle cannot publish is the terminal path's own refusal
  // (here the stand-in bundle fails the handshake),
  // and it fires while it is assembling the argv - BEFORE it would open a terminal home.
  // That is deliberate here: a test that let the terminal path run to its spawn would
  // create a real tmux session on the developer's machine, and `heldHomeNames` would then
  // be answering about sibling worktrees' live agents. What this asserts is which path was
  // taken, not that it completed.
  await dispatcher.dispatch("task-term-claude", { missionMcp: { tools: ["report_status"] } });
  await dispatcher.dispatch("task-term-codex", { missionMcp: { tools: ["report_status"] } });
  assert.equal(supervisor.starts.length, 0);
  for (const agent of ["claude", "codex"] as const) {
    assert.equal(registry.getTask(`task-term-${agent}`)?.status, "failed");
    assert.match(
      registry.getTask(`task-term-${agent}`)?.error ?? "",
      /Mission MCP tools/,
    );
  }
});

test("an embedded launch is handed the same MCP descriptor the terminal argv renders", async () => {
  const repo = seedRepo("mcp-ok-repo");
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({ id: "task-mcp-ok", status: "dispatching", repoRoot: repo, agent: "claude", kind: "scout" }),
  );
  const supervisor = fakeSupervisor(registry);
  let credentialScope: { taskId: string; cwd: string } | null = null;
  await new Dispatcher(registry, async () => {}, {
    supervisor,
    missionMcpDescriptor: async () => ({
      serverName: "mission-control",
      command: "/usr/bin/node",
      args: ["/dist/mcp/server.mjs"],
      env: {},
    }),
    // That descriptor names a path which does not exist, because this test is about WHICH
    // descriptor reaches the supervisor and never about what is inside it. The content guard
    // would - correctly - refuse to launch against it, so it is answered here rather than
    // given a bundle to interrogate. `mission-mcp.test.ts` runs the real handshake.
    verifyMissionMcpTools: async () => ({ ok: true }),
    provisionScoutCredential: (taskId, cwd) => {
      credentialScope = { taskId, cwd };
      return "test-credential";
    },
  }).dispatch("task-mcp-ok", { missionMcp: { tools: ["report_status"] } });

  // One descriptor, rendered into whichever launch grammar the runtime speaks. The ask
  // channel's disallow and redirect are dropped for an embedded session - its questions
  // arrive as structured requests - but `report_status` and the rest were never about
  // asking questions, so the server still rides along.
  assert.equal(supervisor.starts.length, 1);
  assert.equal(supervisor.starts[0]!.mcp?.serverName, "mission-control");
  assert.deepEqual(credentialScope, {
    taskId: "task-mcp-ok",
    cwd: supervisor.starts[0]!.cwd,
  });
});

test("an embedded launch that cannot carry required MCP tools fails rather than starting", async () => {
  const repo = seedRepo("mcp-repo");
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({ id: "task-mcp", status: "dispatching", repoRoot: repo, agent: "claude" }),
  );
  const supervisor = fakeSupervisor(registry);
  await new Dispatcher(registry, async () => {}, {
    supervisor,
    missionMcpDescriptor: async () => null,
  }).dispatch("task-mcp", { missionMcp: { tools: ["submit_ensemble_result"] } });

  // The same rule the terminal path applies to its argv, asked of the thing that actually
  // reaches the child: a member that cannot reach `submit_ensemble_result` would run to
  // completion and then be unable to say so.
  assert.equal(supervisor.starts.length, 0);
  assert.equal(registry.getTask("task-mcp")?.status, "failed");
});

test("a launch is refused when the BUILT bundle does not publish a tool it requires", async () => {
  // The live incident, end to end, through the real guard rather than an injected verdict.
  //
  // Every other check in this path asks whether the bundle EXISTS, and this bundle does. It
  // starts, it completes an MCP handshake, and it serves seven of the eight tools this build
  // declares - which is exactly the state an operator's machine was found in, because the
  // daemon runs from source under `tsx watch` while handing agents a `dist/mcp/server.mjs`
  // that only `npm run build` refreshes and that git ignores. A bundle built before
  // `submit_scout_artifacts` landed reads as a completely healthy install to `existsSync`.
  //
  // What the refusal buys: the scout's prompt tells it to call `submit_scout_artifacts`, and
  // its task cannot reach `done` until it does. Launched against this bundle it works to a
  // finished report and then has nowhere to put it - no error, no warning, nothing red. The
  // task simply never completes. So the launch fails HERE, before the agent spawns.
  const repo = seedRepo("stale-bundle-repo");
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({ id: "task-stale", status: "dispatching", repoRoot: repo, agent: "claude", kind: "scout" }),
  );
  const supervisor = fakeSupervisor(registry);
  const prior = process.env.MISSION_MCP_SERVER;
  process.env.MISSION_MCP_SERVER = writeMcpFixture(join(home, "stale-bundle.mjs"), [
    "share_plan",
    "request_plan_decisions",
    "request_review",
    "create_task",
    "request_input",
    "report_status",
    "submit_ensemble_result",
    // …and NOT submit_scout_artifacts.
  ]);
  try {
    await new Dispatcher(registry, async () => {}, {
      supervisor,
      provisionScoutCredential: () => "test-credential",
    }).dispatch("task-stale", { missionMcp: { tools: ["submit_scout_artifacts"] } });
  } finally {
    if (prior === undefined) delete process.env.MISSION_MCP_SERVER;
    else process.env.MISSION_MCP_SERVER = prior;
  }

  assert.equal(supervisor.starts.length, 0, "nothing may spawn against a bundle missing the tool");
  const task = registry.getTask("task-stale");
  assert.equal(task?.status, "failed");
  // The operator reads this in the task card, so it has to name the tool AND the fix. "The
  // MCP bundle is missing a tool" sends someone hunting through source that already has it.
  assert.match(task?.error ?? "", /submit_scout_artifacts/);
  assert.match(task?.error ?? "", /npm run build/);
});

test("dispatch refuses a question-only MCP bundle before starting Claude or Codex", async (t) => {
  const prior = process.env.MISSION_MCP_SERVER;
  process.env.MISSION_MCP_SERVER = writeMcpFixture(join(home, "question-only.mjs"), ["request_input"]);
  t.after(() => {
    if (prior === undefined) delete process.env.MISSION_MCP_SERVER;
    else process.env.MISSION_MCP_SERVER = prior;
  });

  for (const agent of ["claude", "codex"] as const) {
    const repo = seedRepo(`question-only-${agent}`);
    for (const runtime of ["terminal", "sdk"] as const) {
      const registry = new Registry();
      const id = `question-only-${agent}-${runtime}`;
      registry.upsertTask(mkTask({ id, repoRoot: repo, agent, kind: "ship", status: "dispatching" }));
      const supervisor = fakeSupervisor(registry);
      let spawned = false;
      await new Dispatcher(registry, async () => {}, {
        supervisor,
        resolveRuntime: () => runtime,
        readCodexTerminalConfig: async () => ({ config: { mcp_servers: { "mission-control": { default_tools_approval_mode: "approve" } } }, layers: [] }),
        spawn: async () => { spawned = true; throw new Error("unexpected spawn"); },
      }).dispatch(id);
      assert.equal(spawned, false, `${agent} terminal must not spawn`);
      assert.equal(supervisor.starts.length, 0, `${agent} SDK must not start`);
      const task = registry.getTask(id);
      assert.equal(task?.status, "failed");
      assert.match(task.error ?? "", /does not publish request_plan_decisions/);
    }
  }
});

// A plan task's contract POINTS AT the two planning skills rather than restating them, so the
// invocations have to be resolved before the intent can be composed - and a launch that cannot
// resolve them cannot honour the contract at all. Both cases below are about WHERE that is
// asked: in front of the worktree, or after one has been cut for a task that cannot start.

test("a plan dispatch is refused before a worktree exists when its planning skills are off", async () => {
  const repo = seedRepo("plan-noskill-repo");
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({ id: "task-plan-off", status: "dispatching", repoRoot: repo, agent: "claude", kind: "plan" }),
  );
  const supervisor = fakeSupervisor(registry);

  await new Dispatcher(registry, async () => {}, {
    supervisor,
    planSkills: () => ({
      ok: false,
      message:
        "Enable Skills and the html-plans skill before sending this instruction. "
        + "Switch them on under Settings → Skills, then dispatch again.",
    }),
  }).dispatch("task-plan-off");

  assert.equal(supervisor.starts.length, 0, "nothing may spawn for a contract that cannot be honoured");
  const task = registry.getTask("task-plan-off")!;
  assert.equal(task.status, "failed");
  // The operator reads this on the card, so it has to name the toggle AND where it lives.
  assert.match(task.error ?? "", /Enable Skills and the html-plans skill/);
  assert.match(task.error ?? "", /Settings → Skills/);
  // And the refusal is in FRONT of provisioning, which is the whole reason it sits where the
  // pinned-base check does: a worktree cut here is one that has to be torn down again.
  assert.equal(task.worktreePath, null, "no tree was taken for a launch that was never going to happen");
});

test("a plan launch carries the contract into turn one and requires the tools it names", async () => {
  const repo = seedRepo("plan-contract-repo");
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({
      id: "task-plan-on",
      status: "dispatching",
      repoRoot: repo,
      agent: "claude",
      kind: "plan",
      intent: "plan the archives reading UI",
    }),
  );
  const supervisor = fakeSupervisor(registry);
  // A complete bundle, because a plan launch REQUIRES two of its tools and the guard above
  // would otherwise refuse this dispatch for an unrelated reason.
  const prior = process.env.MISSION_MCP_SERVER;
  process.env.MISSION_MCP_SERVER = writeMcpFixture(join(home, "plan-bundle.mjs"), [
    ...MISSION_MCP_TOOLS,
  ]);
  try {
    await new Dispatcher(registry, async () => {}, {
      supervisor,
      planSkills: () => {
        assert.ok(openDb().prepare("SELECT plan_id FROM managed_plan_reservations WHERE task_id = ?").get("task-plan-on"), "dispatch reserves the plan before provisioning or workflow binding");
        return { ok: true, commands: { htmlPlans: "/html-plans", phasedPlan: "/phased-plan" } };
      },
    }).dispatch("task-plan-on");
  } finally {
    if (prior === undefined) delete process.env.MISSION_MCP_SERVER;
    else process.env.MISSION_MCP_SERVER = prior;
  }

  assert.equal(registry.getTask("task-plan-on")?.status, "running", registry.getTask("task-plan-on")?.error ?? "");
  const start = supervisor.starts[0]!;
  // The operator's own words first, then the contract - the same ordering as the other seam.
  assert.match(start.prompt, /^plan the archives reading UI/);
  assert.match(start.prompt, /--- Mission Control plan ---/);
  assert.match(start.prompt, /\/html-plans/, "the resolved invocation, verbatim");
  assert.match(start.prompt, /\/phased-plan/);
  // And the launch reached our MCP server, which it only does because the kind declared a
  // requirement: nothing in this dispatch's options asked for one.
  assert.ok(start.mcp, "a plan launch carries the Mission MCP descriptor");
  // The skills turn one names reach the supervisor, which refuses the start when its session
  // skill folder failed open and no global link delivers one of them.
  assert.deepEqual(start.requiredSkills, ["html-plans", "phased-plan"]);
});

test("a plan launch is refused when the built bundle cannot publish the review tool", async () => {
  // The requirement is derived from the durable kind rather than from the caller, so this
  // dispatch passes no `missionMcp` at all and is still held to it - which is the difference
  // between a launch requirement and a caller's preference. A plan that reached an agent
  // unable to call `request_plan_decisions` would work up a plan and then ask in prose, which
  // is precisely the failure the whole kind exists to prevent, and nothing would go red.
  const repo = seedRepo("plan-stale-bundle-repo");
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({ id: "task-plan-stale", status: "dispatching", repoRoot: repo, agent: "claude", kind: "plan" }),
  );
  const supervisor = fakeSupervisor(registry);
  const prior = process.env.MISSION_MCP_SERVER;
  process.env.MISSION_MCP_SERVER = writeMcpFixture(
    join(home, "plan-stale-bundle.mjs"),
    [...MISSION_MCP_TOOLS].filter((tool) => tool !== "request_plan_decisions"),
  );
  try {
    await new Dispatcher(registry, async () => {}, {
      supervisor,
      planSkills: () => ({
        ok: true,
        commands: { htmlPlans: "/html-plans", phasedPlan: "/phased-plan" },
      }),
    }).dispatch("task-plan-stale");
  } finally {
    if (prior === undefined) delete process.env.MISSION_MCP_SERVER;
    else process.env.MISSION_MCP_SERVER = prior;
  }

  assert.equal(supervisor.starts.length, 0, "nothing may spawn against a bundle missing the tool");
  const task = registry.getTask("task-plan-stale")!;
  assert.equal(task.status, "failed");
  assert.match(task.error ?? "", /request_plan_decisions/, "name the tool that is missing");
  assert.match(task.error ?? "", /npm run build/, "name the fix");
});

test("a grill-first launch delivers the resolved Grill action ahead of its contract and requires request_plan_decisions", async () => {
  // The success path through the fresh-dispatch seam, not the composer on its own: the
  // dispatcher has to resolve the Library's Grill action (the operator's edited text here),
  // resolve the grill skill for this harness, hand both to the turn-one composer, and require
  // the decisions tool the interview is asked through. Dropping any one of those still
  // launches, so each is asserted on what actually reached the supervisor.
  const repo = seedRepo("grill-first-repo");
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  assert.deepEqual(applySkillsConfig({ enabled: true, skills: { grill: true } }).refused, []);
  const registry = new Registry();
  const actions = new SessionActionManager(registry);
  const shipped = actions.get(GRILL_SESSION_ACTION_ID)!;
  const edited = `${shipped.promptMarkdown}\nAsk about rollout risk in the first round.\n`;
  assert.equal(actions.update(GRILL_SESSION_ACTION_ID, { expectedRevision: shipped.revision, promptMarkdown: edited }).ok, true);
  registry.upsertTask(
    mkTask({
      id: "task-grill-on",
      status: "dispatching",
      repoRoot: repo,
      agent: "claude",
      kind: "ship",
      grillFirst: true,
      intent: "add archive exports",
    }),
  );
  const supervisor = fakeSupervisor(registry);
  let required: readonly string[] = [];

  try {
    await new Dispatcher(registry, async () => {}, {
      supervisor,
      missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
      verifyMissionMcpTools: async (tools) => {
        required = tools;
        return { ok: true as const };
      },
    }).dispatch("task-grill-on");
  } finally {
    const current = actions.get(GRILL_SESSION_ACTION_ID)!;
    actions.reset(GRILL_SESSION_ACTION_ID, current.revision);
    applySkillsConfig({ enabled: false });
  }

  assert.equal(registry.getTask("task-grill-on")?.status, "running", registry.getTask("task-grill-on")?.error ?? "");
  const prompt = supervisor.starts[0]!.prompt;
  assert.match(prompt, /^add archive exports/, "the operator's words stay first");
  const grill = prompt.indexOf(`${GRILL_FIRST_HEADING}\n`);
  assert.ok(grill > 0, "the Grill block was delivered");
  assert.ok(prompt.includes(`\n/grill\n\n${edited}`), "this harness's skill line, then the EDITED instruction verbatim");
  const contract = prompt.indexOf("## Ship task completion handoff");
  assert.ok(contract > grill, "the Grill block comes before the ship contract, which still follows");
  assert.ok(required.includes("request_plan_decisions"), `the launch requires the decisions tool: ${required.join(", ")}`);
  assert.ok(supervisor.starts[0]!.mcp, "and carries the Mission MCP server that publishes it");
  assert.deepEqual(supervisor.starts[0]!.requiredSkills, ["grill"], "the Grill skill is required of the launch");
});

test("a build with no supervisor refuses the runtime rather than silently using the other", async () => {
  const repo = seedRepo("no-sup-repo");
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({ id: "task-nosup", status: "dispatching", repoRoot: repo, agent: "claude" }),
  );
  await new Dispatcher(registry, async () => {}).dispatch("task-nosup");
  const task = registry.getTask("task-nosup")!;
  assert.equal(task.status, "failed");
  // Falling back to a terminal would launch a session whose behaviour is not the one the
  // operator configured, with nothing anywhere saying it happened.
  assert.match(task.error ?? "", /no session supervisor/);
});

test("a managed Pi chat launches with healthy extension tools and no MCP descriptor", async () => {
  const repo = seedRepo("pi-chat-extension-repo");
  setHarnessesConfig({ sessionRuntime: { pi: "sdk" } });
  const registry = new Registry();
  registry.upsertTask(mkTask({
    id: "task-pi-chat", status: "dispatching", repoRoot: repo, agent: "pi", kind: "chat", workflowId: null,
  }));
  const supervisor = fakeSupervisor(registry);
  await new Dispatcher(registry, async () => {}, {
    supervisor,
    piExtensionInstalled: async () => true,
    missionMcpDescriptor: async () => { throw new Error("Pi uses its extension, not an MCP descriptor"); },
    verifyMissionMcpTools: async () => { throw new Error("the extension health check already verifies its bridge"); },
  }).dispatch("task-pi-chat");
  const task = registry.getTask("task-pi-chat")!;
  assert.equal(task.status, "running", task.error ?? "Pi chat must reach running");
  assert.equal(supervisor.starts.length, 1);
  assert.equal(supervisor.starts[0]!.agent, "pi");
  assert.equal(supervisor.starts[0]!.mcp, null);
});

// The voice practice agent is a scripted player on the Agent SDK runtime (docs/voice.md, "The
// practice agents"): it needs no `claude` binary and ignores the configured Claude runtime.
test("a voice practice agent dispatches through the supervisor with Claude on the terminal and no claude binary", async (t) => {
  const repo = seedRepo("voice-practice-repo");
  setHarnessesConfig({ sessionRuntime: { claude: "terminal" } });
  const bin = process.env.MISSION_CLAUDE_BIN;
  process.env.MISSION_CLAUDE_BIN = join(home, "no-such-claude");
  t.after(() => { process.env.MISSION_CLAUDE_BIN = bin; });
  const registry = new Registry();
  registry.upsertTask(mkTask({
    id: "task-practice", status: "dispatching", repoRoot: repo, agent: "claude", kind: "chat", workflowId: null,
    title: VOICE_PRACTICE_TITLES.agent, intent: voicePracticeIntent("agent", "Echo"),
    labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], callSign: "Echo",
  }));
  registry.upsertTask(mkTask({
    id: "task-ordinary-chat", status: "dispatching", repoRoot: repo, agent: "claude", kind: "chat", workflowId: null,
  }));
  const supervisor = fakeSupervisor(registry);
  const dispatcher = new Dispatcher(registry, async () => {}, {
    supervisor,
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpTools: async () => ({ ok: true }),
  });
  await dispatcher.dispatch("task-practice");
  const practice = registry.getTask("task-practice")!;
  assert.equal(practice.status, "running", practice.error ?? "the practice agent must reach running");
  assert.equal(supervisor.starts.length, 1);
  assert.equal(supervisor.starts[0]!.taskId, "task-practice");

  // The same settings refuse an ordinary Claude chat, which does need the binary.
  await dispatcher.dispatch("task-ordinary-chat");
  const ordinary = registry.getTask("task-ordinary-chat")!;
  assert.equal(ordinary.status, "failed");
  assert.match(ordinary.error ?? "", /not found on PATH/);
  assert.equal(supervisor.starts.length, 1);
});

test("Pi refuses chat, plan, and scout dispatch when the installed bridge lacks a required tool", async (t) => {
  const prior = { MISSION_PI_EXTENSION: process.env.MISSION_PI_EXTENSION,
    PI_EXTENSIONS_DIR: process.env.PI_EXTENSIONS_DIR, MISSION_MCP_SERVER: process.env.MISSION_MCP_SERVER };
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const { symlinkSync } = await import("node:fs");
  const { piBridgeSource, piMetadataSource, writePiIntegration } = await import("./helpers/pi-integration.ts");
  const { missionToolsAvailability } = await import("../src/server/mission-tools.ts");
  setHarnessesConfig({ sessionRuntime: { pi: "sdk" } });
  delete process.env.MISSION_MCP_SERVER;

  for (const [kind, missingTool] of [
    ["chat", "dispatch_task"], ["plan", "publish_plan"], ["scout", "submit_scout_artifacts"],
  ] as const) {
    const integration = join(home, `pi-${kind}-incomplete-integration`);
    // A healthy generation first proves this fixture is loadable, not merely broken.
    writePiIntegration(integration);
    process.env.MISSION_PI_EXTENSION = join(integration, "extension.js");
    process.env.PI_EXTENSIONS_DIR = join(home, `pi-${kind}-extensions`);
    mkdirSync(process.env.PI_EXTENSIONS_DIR, { recursive: true });
    symlinkSync(process.env.MISSION_PI_EXTENSION, join(process.env.PI_EXTENSIONS_DIR, "mission-control.js"));
    assert.equal((await missionToolsAvailability("pi")).available, true);
    writePiIntegration(integration, piMetadataSource, piBridgeSource(
      MISSION_MCP_TOOLS.filter((name) => name !== missingTool),
    ));
    const registry = new Registry();
    const id = `task-pi-${kind}-missing-tool`;
    registry.upsertTask(mkTask({
      id, status: "dispatching", repoRoot: seedRepo(`pi-${kind}-missing-tool-repo`), agent: "pi", kind,
    }));
    const supervisor = fakeSupervisor(registry);
    await new Dispatcher(registry, async () => {}, { supervisor }).dispatch(id);
    const task = registry.getTask(id)!;
    assert.equal(task.status, "failed", `${kind} must refuse a bridge missing ${missingTool}`);
    assert.match(task.error ?? "", /healthy Mission Control Pi extension/);
    assert.equal(task.worktreePath, null, "refuse before provisioning");
    assert.equal(supervisor.starts.length, 0, "no agent starts without its required tool");
  }
});

test("managed Pi dispatch requires its extension for ship, bugfix, and chat before provisioning", async () => {
  setHarnessesConfig({ sessionRuntime: { pi: "sdk" } });
  for (const kind of ["ship", "bugfix", "chat"] as const) {
    const registry = new Registry();
    registry.upsertTask(mkTask({
      id: "task-pi-extension", status: "dispatching", agent: "pi", kind,
      repoRoot: seedRepo(`pi-${kind}-extension-missing-repo`),
    }));
    const supervisor = fakeSupervisor(registry);

    await new Dispatcher(registry, async () => {}, {
      supervisor,
      piExtensionInstalled: async () => false,
    }).dispatch("task-pi-extension");

    const task = registry.getTask("task-pi-extension")!;
    assert.equal(task.status, "failed", `${kind} cannot bypass the managed SDK extension preflight`);
    assert.match(task.error ?? "", /Pi SDK requires.*Pi extension.*Settings.*Setup/i);
    assert.equal(task.worktreePath, null);
    assert.equal(supervisor.starts.length, 0);
  }
});

test("a managed Pi dispatch refuses before provisioning when Pi is missing but its extension is ready", async () => {
  const repo = seedRepo("pi-cli-missing-repo");
  setHarnessesConfig({ sessionRuntime: { pi: "sdk" } });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({ id: "task-pi-cli", status: "dispatching", repoRoot: repo, agent: "pi", kind: "chat" }),
  );
  const supervisor = fakeSupervisor(registry);
  const installed = process.env.MISSION_PI_BIN;
  process.env.MISSION_PI_BIN = join(home, "missing-pi");

  try {
    await new Dispatcher(registry, async () => {}, {
      supervisor,
      piExtensionInstalled: async () => true,
    }).dispatch("task-pi-cli");
  } finally {
    process.env.MISSION_PI_BIN = installed;
  }

  const task = registry.getTask("task-pi-cli")!;
  assert.equal(task.status, "failed");
  assert.match(task.error ?? "", /Pi SDK requires.*Pi CLI.*Pi extension.*Settings.*Setup/i);
  assert.equal(task.worktreePath, null);
  assert.equal(supervisor.starts.length, 0);
});

test("a cancel landing mid-launch stops the driver it just started", async () => {
  const repo = seedRepo("cancel-repo");
  setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
  const registry = new Registry();
  registry.upsertTask(
    mkTask({ id: "task-cancel", status: "dispatching", repoRoot: repo, agent: "claude" }),
  );
  const supervisor = fakeSupervisor(registry);
  const dispatcher = new Dispatcher(
    registry,
    // The teardown a cancel triggers. Cancelling here, at the moment the driver has just
    // been started, is what leaves an agent working in a worktree that is being handed back.
    async () => {},
    { supervisor, missionMcpDescriptor: async () => MISSION_DESCRIPTOR, verifyMissionMcpTools: async () => ({ ok: true }) },
  );
  const original = supervisor.start.bind(supervisor);
  supervisor.start = async (input) => {
    const session = await original(input);
    const cur = registry.getTask("task-cancel")!;
    registry.upsertTask({ ...cur, status: "cancelled" });
    return session;
  };

  await dispatcher.dispatch("task-cancel");
  assert.deepEqual(supervisor.stopped, ["sdk:1"]);
  assert.equal(registry.getTask("task-cancel")?.status, "cancelled");
});

test("a drain-refused SDK startup keeps its original refusal when cleanup fails", async t => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  const descriptor = Object.getOwnPropertyDescriptor(liveRun, "deadline")!;
  Object.defineProperty(liveRun, "deadline", { value: Number.MAX_SAFE_INTEGER });
  t.after(() => Object.defineProperty(liveRun, "deadline", descriptor));
  const registry = new Registry();
  const repoRoot = seedRepo("drain-startup-cleanup-fails");
  const task = mkTask({ id: "drain-startup-cleanup-fails", status: "dispatching", repoRoot });
  registry.upsertTask(task);
  const supervisor = fakeSupervisor(registry);
  const originalStart = supervisor.start.bind(supervisor);
  t.mock.method(supervisor, "start", async (input: Parameters<SdkSupervisor["start"]>[0]) => {
    const session = await originalStart(input);
    Object.defineProperty(session, "acceptedPromptFingerprint", { value: Promise.reject(new LiveRunDraining()) });
    return session;
  });
  const stopped = t.mock.method(supervisor, "stop", async () => { throw new Error("cleanup refused"); });
  const dispatcher = new Dispatcher(registry, undefined, { supervisor, resolveRuntime: () => "sdk",
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpTools: async () => ({ ok: true }),
  });
  await dispatcher.dispatch(task.id);
  assert.ok(stopped.mock.callCount() > 0);
  assert.equal(registry.getTask(task.id)?.status, "backlog");
});

for (const sessionKept of [false, true]) test(`a drained retry restores its earlier launch failure with session kept=${sessionKept}`, async () => {
  const { newLaunchFailure } = await import("../src/shared/launch-failure.ts");
  const registry = new Registry();
  const before = mkTask({ id: "failed-launch-retry-drain", status: "failed" });
  before.launchFailure = newLaunchFailure(before, 100, null);
  const latest = { ...before, status: "dispatching" as const, launchFailure: null };
  registry.upsertTask(latest);
  const dispatcher = new Dispatcher(registry);
  const defer = dispatcher as unknown as { recordDeferredLaunch(before: ReturnType<typeof mkTask>, latest: ReturnType<typeof mkTask>, error: string, sessionKept: boolean): void };
  defer.recordDeferredLaunch(before, latest, "draining", sessionKept);
  assert.equal(registry.getTask(before.id)?.status, "failed");
  assert.deepEqual(registry.getTask(before.id)?.launchFailure, { ...before.launchFailure, sessionKept });
});

for (const scenario of ["operator commits", "an untouched fallback branch", "a service shutdown past its deadline"]) test(`drain defers launch with ${scenario}`, async (t) => {
  const { liveRun, LiveRun } = await import("../src/server/live-run.ts");
  const committedDuringPreparation = scenario === "operator commits";
  const shutdown = scenario === "a service shutdown past its deadline";
  const registry = new Registry();
  const repo = seedRepo(`duration-repo-${committedDuringPreparation}-${shutdown}`);
  const task = mkTask({ id: `duration-preparing-${committedDuringPreparation}-${shutdown}`, status: "dispatching", repoRoot: repo, title: "Deadline preparation" });
  registry.upsertTask(task);
  const supervisor = fakeSupervisor(registry);
  let run = new LiveRun();
  t.mock.method(liveRun, "allowsStart", () => run.allowsStart());
  if (shutdown) t.mock.method(liveRun, "track", () => run.track());
  let branch: string | null = null;
  let operatorHead: string | null = null;
  const worktrees = new WorktreeManager(undefined, {
    resolvePolicy: () => ({ enabled: false, maxSlots: 1, setupArgv: null }),
  });
  const dispatcher = new Dispatcher(registry, undefined, {
    supervisor,
    worktrees,
    missionMcpDescriptor: async () => {
      if (branch === null) {
        const provisioned = registry.getTask(task.id);
        assert.equal(provisioned?.provider, "git");
        branch = provisioned?.branch ?? null;
        if (committedDuringPreparation) {
          assert.ok(provisioned?.worktreePath);
          gitIn(provisioned.worktreePath, "commit", "--allow-empty", "-qm", "operator work during preparation");
          operatorHead = gitIn(provisioned.worktreePath, "rev-parse", "HEAD");
          assert.notEqual(operatorHead, provisioned.baseSha);
        }
        if (shutdown) {
          await run.drainForShutdown(0);
          assert.ok(run.inFlight > 0, "the shutdown deadline expired with preparation in progress");
        } else run = new LiveRun(0);
      }
      return MISSION_DESCRIPTOR;
    },
    verifyMissionMcpTools: async () => ({ ok: true }),
  });
  await dispatcher.dispatch(task.id);
  assert.ok(branch, "a real fallback branch was created before expiry");
  assert.equal(registry.getTask(task.id)?.worktreePath, null);
  assert.equal(gitIn(repo, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`), operatorHead ?? "");
  assert.equal(registry.getTask(task.id)?.status, "backlog");
  assert.equal(registry.getTask(task.id)?.error, task.error);
  assert.deepEqual(supervisor.starts, [], "no SDK driver starts after preparation exceeds the deadline");
  const before = registry.getTask(task.id);
  await dispatcher.dispatch(task.id);
  assert.deepEqual(registry.getTask(task.id), before, "queued work is preserved throughout drain");
  assert.equal((shutdown ? run : liveRun).inFlight, 0);
  if (!committedDuringPreparation) {
    run = new LiveRun();
    await dispatcher.dispatch(task.id);
    assert.equal(registry.getTask(task.id)?.status, "running", "restart can recreate the untouched branch");
    assert.equal(supervisor.starts.length, 1);
  }
});

for (const scheduled of [false, true]) {
  for (const expiresDuringPreparation of [false, true]) {
    test(`drain ${scheduled ? "defers scheduled" : "records an interrupted manual"} chat ${expiresDuringPreparation ? "during preparation" : "before dispatch"}`, async t => {
      const { liveRun } = await import("../src/server/live-run.ts");
      const registry = new Registry();
      const id = `drain-chat-${scheduled}-${expiresDuringPreparation}`;
      const repo = seedRepo(id);
      const task = mkTask({ id, kind: "chat", status: "dispatching", repoRoot: repo,
        scheduleId: scheduled ? "chat-mission" : null });
      registry.upsertTask(task);
      const supervisor = fakeSupervisor(registry);
      let admitting = expiresDuringPreparation;
      let prepared = false;
      t.mock.method(liveRun, "allowsStart", () => admitting);
      const dispatcher = new Dispatcher(registry, undefined, {
        supervisor,
        resolveRuntime: () => "sdk",
        worktrees: new WorktreeManager(undefined, {
          resolvePolicy: () => ({ enabled: false, maxSlots: 1, setupArgv: null }),
        }),
        missionMcpDescriptor: async () => {
          prepared = true;
          admitting = false;
          return MISSION_DESCRIPTOR;
        },
        verifyMissionMcpTools: async () => ({ ok: true }),
      });
      await dispatcher.dispatch(id);
      assert.equal(prepared, expiresDuringPreparation);
      assert.deepEqual(supervisor.starts, []);
      const result = registry.getTask(id);
      assert.equal(result?.status, scheduled ? "backlog" : "failed");
      if (scheduled) assert.equal(result?.error, task.error);
      else {
        assert.match(result?.error ?? "", /draining after its live duration/);
        assert.ok(result?.launchFailure);
      }
    });
  }
}

test("default dispatch applies auto permission mode across Claude, Codex, and Gemini", async () => {
  // No setHarnessesConfig or feature-flag overrides: shipped defaults govern runtime
  // selection, Gemini availability, and autoModeOnDispatch.
  const registry = new Registry();
  for (const agent of ["claude", "codex", "gemini"] as const) {
    registry.upsertTask(
      mkTask({
        id: `task-default-auto-${agent}`,
        status: "dispatching",
        repoRoot: seedRepo(`default-auto-${agent}-repo`),
        agent,
      }),
    );
  }
  const supervisor = fakeSupervisor(registry);
  const dispatcher = new Dispatcher(registry, async () => {}, {
    supervisor,
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpTools: async () => ({ ok: true }),
  });

  await dispatcher.dispatch("task-default-auto-claude");
  await dispatcher.dispatch("task-default-auto-codex");
  await dispatcher.dispatch("task-default-auto-gemini");

  const modesByAgent = new Map(supervisor.starts.map((start) => [start.agent, start.permissionMode]));
  assert.equal(modesByAgent.get("claude"), "auto");
  assert.equal(modesByAgent.get("codex"), "approveForMe");
  assert.equal(modesByAgent.get("gemini"), "auto");

  // Explicitly disabling autoModeOnDispatch clears permissionMode for all three harnesses.
  setHarnessesConfig({ autoModeOnDispatch: false });
  const disabledRegistry = new Registry();
  const disabledSupervisor = fakeSupervisor(disabledRegistry);
  const disabledDispatcher = new Dispatcher(disabledRegistry, async () => {}, {
    supervisor: disabledSupervisor,
    missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
    verifyMissionMcpTools: async () => ({ ok: true }),
  });
  for (const agent of ["claude", "codex", "gemini"] as const) {
    disabledRegistry.upsertTask(
      mkTask({
        id: `task-disabled-auto-${agent}`,
        status: "dispatching",
        repoRoot: seedRepo(`disabled-auto-${agent}-repo`),
        agent,
      }),
    );
    await disabledDispatcher.dispatch(`task-disabled-auto-${agent}`);
    assert.equal(disabledRegistry.getTask(`task-disabled-auto-${agent}`)?.status, "running");
  }
  assert.equal(disabledSupervisor.starts.length, 3);
  for (const start of disabledSupervisor.starts) {
    assert.equal(start.permissionMode, null, `${start.agent} should receive null when autoModeOnDispatch is false`);
  }
});

test("dispatching a shelved Gemini task with an effort-suffixed model normalizes to base model and effort while honoring explicit overrides", async (t) => {
  applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: true });
  t.after(() => {
    applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled: false });
  });

  // 1. Legacy effort-suffixed pin with null task effort -> base model + suffix effort.
  {
    const registry = new Registry();
    registry.upsertTask(
      mkTask({
        id: "task-gemini-legacy",
        status: "dispatching",
        repoRoot: seedRepo("gemini-legacy-model-repo"),
        agent: "gemini",
        kind: "ship",
        model: "gemini-4-neon-low",
        effort: null,
      }),
    );
    const supervisor = fakeSupervisor(registry);
    await new Dispatcher(registry, async () => {}, {
      supervisor,
      missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
      verifyMissionMcpTools: async () => ({ ok: true }),
    }).dispatch("task-gemini-legacy");
    assert.equal(supervisor.starts.length, 1);
    assert.equal(supervisor.starts[0]!.model, "gemini-4-neon");
    assert.equal(supervisor.starts[0]!.effort, "low");
  }

  // 2. Explicit task effort wins over the legacy model suffix.
  {
    const registry = new Registry();
    registry.upsertTask(
      mkTask({
        id: "task-gemini-explicit-effort",
        status: "dispatching",
        repoRoot: seedRepo("gemini-explicit-effort-repo"),
        agent: "gemini",
        kind: "ship",
        model: "gemini-4-neon-low",
        effort: "xhigh",
      }),
    );
    const supervisor = fakeSupervisor(registry);
    await new Dispatcher(registry, async () => {}, {
      supervisor,
      missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
      verifyMissionMcpTools: async () => ({ ok: true }),
    }).dispatch("task-gemini-explicit-effort");
    assert.equal(supervisor.starts.length, 1);
    assert.equal(supervisor.starts[0]!.model, "gemini-4-neon");
    assert.equal(supervisor.starts[0]!.effort, "xhigh");
  }

  // 3. Kind default effort wins over the legacy model suffix when task effort is null.
  setHarnessesConfig({ kindDefaults: { ship: { agent: "gemini", model: null, effort: "medium" } } });
  {
    const registry = new Registry();
    registry.upsertTask(
      mkTask({
        id: "task-gemini-kind-effort",
        status: "dispatching",
        repoRoot: seedRepo("gemini-kind-effort-repo"),
        agent: "gemini",
        kind: "ship",
        model: "gemini-4-neon-low",
        effort: null,
      }),
    );
    const supervisor = fakeSupervisor(registry);
    await new Dispatcher(registry, async () => {}, {
      supervisor,
      missionMcpDescriptor: async () => MISSION_DESCRIPTOR,
      verifyMissionMcpTools: async () => ({ ok: true }),
    }).dispatch("task-gemini-kind-effort");
    assert.equal(supervisor.starts.length, 1);
    assert.equal(supervisor.starts[0]!.model, "gemini-4-neon");
    assert.equal(supervisor.starts[0]!.effort, "medium");
  }
});
