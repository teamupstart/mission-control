import { idleQuery, ScriptedServer } from "./helpers/resident-sdk-fakes.ts";
import { writeMcpFixture } from "./helpers/mcp-fixture.ts";
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seedGitRepo } from "./helpers/git-fixture.ts";

import type { Persona } from "../src/shared/workflow.ts";
import type { Session } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

// Dispatch residents through the real task and standing-instruction path. The routing
// tests also run the real supervisor and SDK adapters over scripted vendor connections.

ensureNativeStateLockAddon();

const home = tempDir("mission-residents-dispatch-");
process.env.HARNESS_HOME = home;
process.env.MISSION_CLAUDE_BIN = "/bin/echo";
process.env.MISSION_CODEX_BIN = "/bin/echo";
// Every MCP-client launch is granted the operator input tools and the retro's report tool
// (`withOperatorInputTools`), and a launch refuses a bundle that does not publish a granted tool.
process.env.MISSION_MCP_SERVER = writeMcpFixture(join(home, "mcp.mjs"), ["schedule_next_iteration", "get_resident_instructions", "propose_resident_instruction_changes", "request_session_control", "request_input", "request_plan_decisions", "report_retro_outcome"]);

const { Registry } = await import("../src/server/registry.ts");
const { RESIDENT_LAUNCH_TASK_CREATE, TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ResidentManager } = await import("../src/server/residents/manager.ts");
const {
  RESIDENT_SESSION_CONTROL_HEADING,
  RESIDENT_SESSION_CONTROL_SECTION,
  RESIDENT_STANDING_HEADING,
  composeResidentLaunch,
  residentStandingRestatement,
  residentStandingSection,
} = await import("../src/server/residents/launch.ts");
const { closeDb, openDb, getStandingInstructions } = await import("../src/server/db.ts");
const { setHarnessesConfig } = await import("../src/server/harnesses.ts");
const { standingInstructionsView, updateStandingInstructions } = await import("../src/server/instructions/config.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { STANDING_INSTRUCTIONS_HEADING } = await import("../src/server/instructions/compose.ts");
const { ResidentProfileRevisionSchema, RESIDENT_OPENING_TURN, residentRunSummary } = await import("../src/shared/residents.ts");
const { getResidentRun } = await import("../src/server/residents/store.ts");

const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
const { HARNESSES } = await import("../src/server/harness/index.ts");
const { claudeSdkSpec } = await import("../src/server/harness/claude/sdk.ts");
const { codexSdkSpec } = await import("../src/server/harness/codex/sdk.ts");
type SdkSupervisor = InstanceType<typeof SdkSupervisor>;
type Registry = InstanceType<typeof Registry>;

const repos: string[] = [];
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  for (const repo of repos) rmSync(repo, { recursive: true, force: true });
  delete process.env.MISSION_CLAUDE_BIN;
  delete process.env.MISSION_CODEX_BIN;
  delete process.env.MISSION_MCP_SERVER;
});

beforeEach(() => {
  openDb().exec("DELETE FROM app_config");
  // The operator's configured runtime is the TERMINAL, which a resident must not follow.
  setHarnessesConfig({ sessionRuntime: { claude: "terminal", codex: "terminal", pi: "terminal" } });
});

const PERSONA: Persona = {
  id: "persona-release-watch",
  name: "Release Watch",
  normalizedName: "release watch",
  description: "",
  guidanceMarkdown: "You watch release branches and flag regressions.",
  runner: null,
  model: null,
  effort: null,
  revision: 3,
  archivedAt: null,
  createdAt: 0,
  updatedAt: 0,
  provenance: null,
  builtin: false,
};

function seedRepo(name: string): string {
  const repo = join(home, name);
  seedGitRepo(repo, { branch: "main", files: { "file.txt": "base\n" } });
  return realpathSync(repo);
}

let seq = 0;
function recordingSupervisor(registry: Registry, live: SdkSupervisor | null = null) {
  const starts: Parameters<SdkSupervisor["start"]>[0][] = [];
  const supervisor = {
    starts,
    async start(input: Parameters<SdkSupervisor["start"]>[0]): Promise<Session> {
      starts.push(input);
      if (live) return live.start(input);
      const session = registry.registerSdkSession({
        id: `sdk:resident-${++seq}`,
        agent: input.agent,
        name: input.name,
        cwd: input.cwd,
      });
      // The real supervisor writes the row (the run's evidence) and records what it sent.
      const { upsertSdkSession } = await import("../src/server/sdk/store.ts");
      upsertSdkSession({
        id: session.id,
        agent: input.agent,
        agentSessionId: null,
        cwd: input.cwd,
        taskId: input.taskId,
        model: input.model,
        effort: input.effort,
        permissionMode: input.permissionMode,
        status: "starting",
        turnInProgress: true,
      });
      if (input.standingInstructions?.delivery.text) {
        registry.recordStandingInstructions(session.id, input.standingInstructions.delivery);
      }
      return session;
    },
    async stop(): Promise<void> {},
    taskLiveness: () => null,
    liveSessionForTask: () => null,
  };
  return supervisor as typeof supervisor & SdkSupervisor;
}

const residentManagers: InstanceType<typeof ResidentManager>[] = [];
afterEach(async () => { for (const manager of residentManagers.splice(0)) await manager.stop(); });

function residentFixture(persona: { current: Persona }, live = false) {
  const registry = new Registry();
  const liveSupervisor = live ? new SdkSupervisor(registry) : null;
  const supervisor = recordingSupervisor(registry, liveSupervisor);
  const tasks = new TaskManager(registry, undefined, supervisor);
  const residents = new ResidentManager({
    registry,
    createTask: (input, internal) => tasks.create(input, internal, RESIDENT_LAUNCH_TASK_CREATE),
    persona: (id) => (id === persona.current.id ? persona.current : null),
  });
  tasks.registerResidentLaunch((task, repository, runtime) => residents.composeLaunch(task, repository, runtime));
  residents.start();
  residentManagers.push(residents);
  return { registry, supervisor, tasks, residents, liveSupervisor };
}

function profileSettings(agent: "claude" | "codex", instructions: string) {
  return ResidentProfileRevisionSchema.parse({
    identity: { name: `Release Watch ${agent} ${++seq}` },
    persona: { personaId: PERSONA.id },
    instructions: { markdown: instructions },
    execution: agent === "claude"
      ? { agent, model: "claude-haiku-4-5", effort: "high" }
      : { agent, model: "gpt-6-luna", effort: null },
  });
}

for (const [agent, mechanism] of [
  ["claude", "claude-sdk-system-prompt-append"],
  ["codex", "codex-developer-instructions"],
] as const) {
  test(`a ${agent} resident launches with its Persona and both operator input routing rules`, async (t) => {
    const repo = seedRepo(`resident-${agent}`);
    repos.push(repo);
    const persona = { current: PERSONA };
    const { registry, supervisor, residents, liveSupervisor } = residentFixture(persona, true);
    if (agent === "codex") {
      const codexHome = tempDir("resident-dispatch-codex-");
      writeFileSync(join(codexHome, "models_cache.json"), JSON.stringify({
        models: [{ slug: "gpt-6-luna", context_window: 272_000, effective_context_window_percent: 95 }],
      }));
      const previousHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = codexHome;
      t.after(() => {
        if (previousHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousHome;
      });
    }
    const previous = HARNESSES[agent].sdk;
    t.after(async () => {
      HARNESSES[agent].sdk = previous;
      await liveSupervisor!.stopAll(50);
    });
    let instructions: string | undefined;
    const codex = new ScriptedServer({
      initialize: () => ({}),
      "config/read": () => ({ config: { developer_instructions: null } }),
      "thread/start": () => ({ thread: { id: "resident-thread", status: { type: "idle" }, turns: [] } }),
      "turn/start": () => ({ turn: { id: "resident-turn", status: "inProgress" } }),
      "turn/interrupt": () => ({}),
    });
    HARNESSES[agent].sdk = agent === "claude"
      ? claudeSdkSpec({
          executable: async () => "/bin/echo",
          env: () => ({}),
          query: async ({ options }) => {
            instructions = options.systemPrompt?.append;
            return idleQuery(() => Object.keys(options.mcpServers ?? {}));
          },
        })
      : codexSdkSpec({ connect: async () => codex });
    const created = residents.createProfile(profileSettings(agent, "Flag regressions before anything else."));
    assert.ok(created.ok);
    const outcome = await residents.launch(created.profile.id, {
      repoRoot: repo,
      instructions: "Focus on the release branch today.",
      requestId: `req-${agent}`,
    });
    if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));

    assert.equal(supervisor.starts.length, 1, "the SDK path was taken despite a terminal runtime setting");
    const start = supervisor.starts[0]!;
    assert.equal(start.agent, agent);
    assert.equal(start.model, agent === "claude" ? "claude-haiku-4-5" : "gpt-6-luna");
    assert.equal(start.effort, agent === "claude" ? "high" : null);
    assert.equal(start.taskId, outcome.result.taskId);
    assert.equal(start.acceptedGoalPrompt, RESIDENT_OPENING_TURN);
    assert.doesNotMatch(start.prompt, /release branches and flag regressions/, "the persona is not turn one");
    const delivery = start.standingInstructions!.delivery;
    assert.equal(delivery.mechanism, mechanism);
    assert.ok(delivery.text.includes(`/residents/profiles/${created.profile.id}/state`));
    assert.match(delivery.text, /RESIDENT_STATE_DIR/);
    assert.equal(
      delivery.text.split("\n\n### Durable resident state")[0],
      [
        `${RESIDENT_STANDING_HEADING}: ${PERSONA.name}`,
        PERSONA.guidanceMarkdown,
        "### Profile instructions\n\nFlag regressions before anything else.",
        "### Instructions for this run\n\nFocus on the release branch today.",
      ].join("\n\n"),
    );
    if (agent === "codex") {
      const params = codex.calls("thread/start")[0]?.params as { developerInstructions?: string } | undefined;
      instructions = params?.developerInstructions;
    }
    assert.ok(instructions, "vendor launch carries instructions");
    assert.ok(instructions.includes(delivery.text), "vendor launch carries the resident instructions");
    const prefix = agent === "claude" ? "mcp__mission-control__" : "";
    assert.ok(instructions.includes(`use Mission Control's \`${prefix}request_input\` MCP tool`));
    assert.ok(instructions.includes(`approval of a plan, use \`${prefix}request_plan_decisions\``));
    const task = registry.getTask(outcome.result.taskId)!;
    assert.equal(task.status, "running");
    assert.equal(registry.getSession(task.sessionId!)?.agent, agent);
  });
}

test("a resident without a Persona launches on its profile instructions, and its run reads back without one", async () => {
  const repo = seedRepo("resident-no-persona");
  repos.push(repo);
  const { supervisor, residents } = residentFixture({ current: PERSONA });
  const settings = { ...profileSettings("claude", "Summarize blockers first."), persona: { personaId: "" } };
  const created = residents.createProfile(settings);
  assert.ok(created.ok, created.ok ? "" : created.error);
  const outcome = await residents.launch(created.profile.id, { repoRoot: repo, requestId: "req-no-persona" });
  if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));

  assert.equal(
    supervisor.starts[0]!.standingInstructions!.delivery.text.split("\n\n### Durable resident state")[0],
    `${RESIDENT_STANDING_HEADING}: ${settings.identity.name}\n\n### Profile instructions\n\nSummarize blockers first.`,
  );
  const stored = getResidentRun(outcome.result.run.id)!;
  assert.equal(stored.run.persona, null);
  assert.equal(residentRunSummary(stored.run)!.personaName, null);

  // Neither a Persona nor instructions gives no role, so it is refused at launch as on save.
  assert.equal(residents.settingsProblem({ ...settings, instructions: { markdown: "" } }), "choose a Persona or write profile instructions");
});

test("the resident section follows the repository standing instructions in one delivery", async () => {
  const repo = seedRepo("resident-with-rules");
  repos.push(repo);
  const view = standingInstructionsView();
  assert.equal(updateStandingInstructions({
    expectedEtag: view.etag,
    default: "Keep the worktree tidy.",
    residents: "Summarize decisions for the operator.",
    repositories: { [repo]: "Never force-push." },
  }).ok, true);
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID, enabled: true }).ok);
  const { supervisor, residents } = residentFixture({ current: PERSONA });
  const created = residents.createProfile(profileSettings("claude", ""));
  assert.ok(created.ok);
  await residents.launch(created.profile.id, { repoRoot: repo, requestId: "req-with-rules" });
  const text = supervisor.starts[0]!.standingInstructions!.delivery.text;
  assert.ok(text.startsWith([
    STANDING_INSTRUCTIONS_HEADING,
    "Keep the worktree tidy.",
    "Never force-push.",
    "## Standing instructions for residents",
    "Summarize decisions for the operator.",
    `${RESIDENT_STANDING_HEADING}: ${PERSONA.name}`,
  ].join("\n\n")), text);
  assert.equal(text.split("Summarize decisions for the operator.").length, 2);
  assert.doesNotMatch(text, /Profile instructions/, "an empty profile instruction adds no heading");

  const off = applyFeatureFlagIntent({ kind: "flag", id: RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID, enabled: false });
  assert.ok(off.ok);
  await residents.launch(created.profile.id, { repoRoot: repo, requestId: "req-with-preview-off" });
  const disabled = supervisor.starts[1]!.standingInstructions!.delivery.text;
  assert.doesNotMatch(disabled, /Summarize decisions for the operator/);
});

test("a resume replays the persona the run pinned, after the profile and the Persona are both edited", async () => {
  const repo = seedRepo("resident-resume");
  repos.push(repo);
  const persona = { current: PERSONA };
  const { supervisor, residents } = residentFixture(persona);
  const created = residents.createProfile(profileSettings("claude", "Original profile brief."));
  assert.ok(created.ok);
  const outcome = await residents.launch(created.profile.id, { repoRoot: repo, requestId: "req-resume" });
  if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));
  const sessionId = `sdk:resident-${seq}`;
  const launched = supervisor.starts[0]!.standingInstructions!.delivery.text;

  persona.current = { ...PERSONA, guidanceMarkdown: "A rewritten role." };
  const edited = residents.updateProfile(created.profile.id, 1, profileSettings("claude", "A new profile brief."));
  assert.ok(edited.ok, edited.ok ? "" : edited.error);

  // What `SdkSupervisor.restore` replays: the launch snapshot, keyed by the session.
  assert.equal(getStandingInstructions(sessionId)?.text, launched);
  assert.match(launched, /Original profile brief\./);
  assert.match(launched, /release branches and flag regressions/);
  // And a recomposition for the same task reads the RUN, never the profile's current revision.
  const recomposed = residents.composeLaunch(
    { id: outcome.result.taskId, agent: "claude" } as never,
    { text: "", mechanism: "none", sources: [] },
    "sdk",
  );
  assert.equal(recomposed.text, launched);
});

test("the built-in Sidekick launches on its Persona's guidance, a run pinned to the instructions-only revision keeps it, and a duplicate's instructions follow the Persona", async () => {
  const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
  const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
  const { reconcileBuiltinResidentProfiles } = await import("../src/server/residents/store.ts");
  const { residentRestartRequestId } = await import("../src/shared/residents.ts");
  const SIDEKICK = "builtin:sidekick";
  const persona = BUILTIN_PERSONAS.find((candidate) => candidate.id === SIDEKICK)!;
  const shipped = BUILTIN_RESIDENTS.find((builtin) => builtin.id === SIDEKICK)!;
  const repo = seedRepo("resident-sidekick");
  repos.push(repo);
  const { supervisor, residents } = residentFixture({ current: persona });
  /** The resident section of a launch: the role heading up to the durable-state section. */
  const roleOf = (index: number) => {
    const text = supervisor.starts[index]!.standingInstructions!.delivery.text;
    return text.slice(text.indexOf(RESIDENT_STANDING_HEADING), text.indexOf("\n\n### Durable resident state"));
  };
  const launch = async (profileId: string, requestId: string) => {
    const outcome = await residents.launch(profileId, { repoRoot: repo, requestId });
    if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));
    return outcome.result;
  };

  // What #2005 shipped: no Persona, the seed as the built-in's own instructions.
  reconcileBuiltinResidentProfiles([{ ...shipped, settings: { ...shipped.settings, persona: { personaId: "" }, instructions: { markdown: persona.guidanceMarkdown } } }], 1);
  const pinned = await launch(SIDEKICK, "req-sidekick-pinned");
  assert.equal(pinned.run.profileRevision, 1);
  assert.equal(pinned.run.persona, null);
  const pinnedRole = `${RESIDENT_STANDING_HEADING}: Sidekick\n\n### Profile instructions\n\n${persona.guidanceMarkdown}`;
  assert.equal(roleOf(0), pinnedRole);

  // This build's daemon start writes the Persona association as the next revision.
  reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 2);
  const recomposed = residents.composeLaunch({ id: pinned.taskId, agent: "claude" } as never, { text: "", mechanism: "none", sources: [] }, "sdk");
  assert.equal(recomposed.text.slice(0, recomposed.text.indexOf("\n\n### Durable resident state")), pinnedRole, "the pinned run keeps exactly what it launched with");

  // Restart on new profile: end the old run and launch its replacement on the current revision.
  residents.endRun(pinned.run.id);
  const restarted = await launch(SIDEKICK, residentRestartRequestId(pinned.run.id));
  assert.equal(restarted.run.profileRevision, 2);
  assert.deepEqual(restarted.run.persona, { personaId: SIDEKICK, name: "Sidekick", guidanceMarkdown: persona.guidanceMarkdown });
  assert.equal(roleOf(1), `${RESIDENT_STANDING_HEADING}: Sidekick\n\n${persona.guidanceMarkdown}`, "the Persona's guidance is the whole role, with no empty instructions section");

  // An operator's duplicate keeps the Persona and adds its own instructions after the guidance.
  const copy = residents.createProfile({
    ...shipped.settings,
    identity: { ...shipped.settings.identity, name: "Sidekick copy" },
    instructions: { markdown: "Also watch the release branch." },
  });
  assert.ok(copy.ok, copy.ok ? "" : copy.error);
  await launch(copy.profile.id, "req-sidekick-copy");
  assert.equal(
    roleOf(2),
    `${RESIDENT_STANDING_HEADING}: Sidekick\n\n${persona.guidanceMarkdown}\n\n### Profile instructions\n\nAlso watch the release branch.`,
  );
});

test("the composer adds nothing when every contributor is silent, and keeps a repository mechanism", () => {
  const repository = { text: "rules", mechanism: "claude-sdk-system-prompt-append" as const, sources: [] };
  const run = {
    profileId: "test-profile",
    persona: { personaId: "p", name: "P", guidanceMarkdown: "" },
    settings: ResidentProfileRevisionSchema.parse({ identity: { name: "n" }, persona: { personaId: "p" } }),
    runInstructions: "",
  } as never;
  assert.equal(
    composeResidentLaunch({ run, agent: "claude", runtime: "sdk" }, repository, []).standing,
    repository,
  );
  const composed = composeResidentLaunch({ run, agent: "claude", runtime: "sdk" }, repository).standing;
  assert.equal(composed.mechanism, "claude-sdk-system-prompt-append");
  assert.equal(composed.text.split("\n\n### Durable resident state")[0], `rules\n\n${RESIDENT_STANDING_HEADING}: P`);
  assert.match(composed.text, /residents\/profiles\/test-profile\/state/);
});

test("a resident task dispatched without a composer fails rather than starting an agent with no role", async () => {
  const repo = seedRepo("resident-no-composer");
  repos.push(repo);
  const registry = new Registry();
  const supervisor = recordingSupervisor(registry);
  const tasks = new TaskManager(registry, undefined, supervisor);
  const residents = new ResidentManager({
    registry,
    createTask: (input, internal) => tasks.create(input, internal, RESIDENT_LAUNCH_TASK_CREATE),
    persona: () => PERSONA,
  });
  residents.start();
  residentManagers.push(residents);
  const created = residents.createProfile(profileSettings("claude", ""));
  assert.ok(created.ok);
  const outcome = await residents.launch(created.profile.id, { repoRoot: repo, requestId: "req-no-composer" });
  if (!("result" in outcome) || outcome.result.state !== "failed") assert.fail(JSON.stringify(outcome));
  assert.match(outcome.result.error, /no resident launch composer/);
  assert.equal(supervisor.starts.length, 0);
});

for (const agent of ["claude", "codex"] as const) {
  test(`a repo-less ${agent} resident uses a run directory, no Git provisioning, and no repository observers`, async () => {
    const { existsSync } = await import("node:fs");
    const { taskHasRepository } = await import("../src/shared/task.ts");
    const { taskRepoRefs, taskHasWorktrees } = await import("../src/shared/task-repos.ts");
    const { isRetentionCandidate } = await import("../src/server/task-resource-generation.ts");
    const { teardownWorktree } = await import("../src/server/dispatcher.ts");
    const { getTask } = await import("../src/server/db.ts");
    const { registry, supervisor, residents } = residentFixture({ current: PERSONA });
    try {
      const created = residents.createProfile(profileSettings(agent, "Keep watching."));
      assert.ok(created.ok);
      const outcome = await residents.launch(created.profile.id, { repoRoot: null, requestId: `no-repo-${agent}` });
      if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));
      const task = getTask(outcome.result.taskId)!;
      const cwd = outcome.result.run.workspaceDir!;
      assert.ok(existsSync(cwd));
      assert.equal(task.repoRoot, cwd);
      assert.equal(task.workspaceKind, "resident-workspace");
      assert.equal(task.worktreePath, null);
      assert.equal(task.provider, null);
      assert.equal(task.branch, null);
      assert.equal(task.baseSha, null);
      assert.equal(taskHasRepository(task), false);
      assert.deepEqual(taskRepoRefs(task), []);
      assert.equal(taskHasWorktrees(task), false);
      assert.equal(isRetentionCandidate({ ...task, status: "done" }), false);
      assert.deepEqual(registry.driverGitTargets(), []);
      assert.deepEqual(registry.prPollTargets(), []);
      assert.deepEqual(registry.extraRepoPrPollTargets(), []);
      const start = supervisor.starts[0]!;
      assert.equal(start.cwd, cwd);
      assert.equal(start.repoRoot, null);
      assert.equal(start.gitRoot, null);
      assert.match(start.standingInstructions!.delivery.text, /Resident role/);
      assert.doesNotMatch(start.prompt, /Plan inputs and discovery|pull request|repository scope/);
      await teardownWorktree(task);
      assert.ok(existsSync(cwd), "the repository cleanup path must leave the directory alone");
      const replay = await residents.launch(created.profile.id, { repoRoot: null, requestId: `no-repo-${agent}` });
      assert.deepEqual(replay, outcome);
      assert.equal(supervisor.starts.length, 1);
    } finally {
      await residents.stop();
    }
  });
}

test("session-control guidance reaches built-in, overridden, duplicated, and custom residents across harnesses and compaction, and skips Copilot and inspection-only residents", async () => {
  const { BUILTIN_RESIDENTS, builtinResidentProfileId } = await import("../src/server/residents/builtin-residents.ts");
  const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
  const { reconcileBuiltinResidentProfiles, writeResidentProfileOverrides } = await import("../src/server/residents/store.ts");
  const { kindMissionMcpRequirement, withSystemResidentTools } = await import("../src/server/mission-mcp.ts");
  const { mkTask } = await import("./helpers/session-fixture.ts");

  const repo = seedRepo("resident-session-control-guidance");
  repos.push(repo);
  const sidekickPersona = BUILTIN_PERSONAS.find((candidate) => candidate.id === "builtin:sidekick")!;
  const { supervisor, residents } = residentFixture({ current: sidekickPersona });
  reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, 10);

  // 1. Built-in Agent Shepherd (with saved built-in override) and built-in Sidekick.
  const shepherdId = builtinResidentProfileId("agent-shepherd");
  const shepherdShipped = BUILTIN_RESIDENTS.find((b) => b.id === shepherdId)!;
  const overrideResult = writeResidentProfileOverrides({
    id: shepherdId,
    expectedRevision: 1,
    defaults: shepherdShipped.settings,
    loopSchedule: { loop: { delaySeconds: 600 }, schedule: shepherdShipped.settings.schedule },
    at: 11,
  });
  assert.equal(overrideResult.status, "ok");

  for (const [label, profileId] of [
    ["overridden built-in Agent Shepherd", shepherdId],
    ["built-in Sidekick", builtinResidentProfileId("sidekick")],
  ] as const) {
    const startIndex = supervisor.starts.length;
    const outcome = await residents.launch(profileId, { repoRoot: repo, requestId: `req-${profileId}` });
    if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));
    const delivered = supervisor.starts[startIndex]!.standingInstructions!.delivery.text;
    assert.ok(delivered.includes(RESIDENT_SESSION_CONTROL_SECTION), `${label} receives session-control guidance on launch`);
    assert.ok(delivered.includes("request_session_control"), `${label} names request_session_control`);
    assert.match(delivered, /Never use `request_input` to ask the operator for session control/, `${label} forbids request_input for session control`);
    assert.ok(
      delivered.indexOf(RESIDENT_SESSION_CONTROL_HEADING) > delivered.indexOf(RESIDENT_STANDING_HEADING),
      `${label} receives session-control guidance after its role`,
    );
    const restated = residentStandingRestatement(outcome.result.run);
    assert.ok(restated.includes(RESIDENT_SESSION_CONTROL_SECTION), `${label} retains session-control guidance after compaction`);
  }

  // 2. Duplicated built-in with completely replaced instructions, and custom residents (with/without
  //    controlOtherSessions, with/without Persona, across Claude, Codex, and Gemini).
  const sidekickShipped = BUILTIN_RESIDENTS.find((b) => b.id === builtinResidentProfileId("sidekick"))!;
  const duplicated = residents.createProfile({
    ...sidekickShipped.settings,
    identity: { ...sidekickShipped.settings.identity, name: "Custom Sidekick Override" },
    persona: { personaId: "" },
    instructions: { markdown: "Completely replaced custom prompt." },
  });
  assert.ok(duplicated.ok, duplicated.ok ? "" : duplicated.error);
  const dupStart = supervisor.starts.length;
  const dupLaunch = await residents.launch(duplicated.profile.id, { repoRoot: repo, requestId: "req-dup-sidekick" });
  if (!("result" in dupLaunch) || dupLaunch.result.state !== "launched") assert.fail(JSON.stringify(dupLaunch));
  assert.ok(
    supervisor.starts[dupStart]!.standingInstructions!.delivery.text.includes(RESIDENT_SESSION_CONTROL_SECTION),
    "duplicated built-in with replaced instructions still receives session-control guidance",
  );

  const none = { text: "", mechanism: "none" as const, sources: [] };
  for (const agent of ["claude", "codex", "gemini"] as const) {
    for (const controlOtherSessions of [false, true]) {
      const customRun = {
        profileId: `custom-${agent}-${controlOtherSessions}`,
        persona: null,
        runInstructions: "",
        settings: ResidentProfileRevisionSchema.parse({
          identity: { name: `Custom ${agent}` },
          persona: { personaId: "" },
          instructions: { markdown: "Do custom resident work." },
          execution: { agent },
          authority: { controlOtherSessions },
        }),
      } as never;
      const delivered = composeResidentLaunch({ run: customRun, agent, runtime: "sdk" }, none).standing.text;
      assert.ok(
        delivered.includes(RESIDENT_SESSION_CONTROL_SECTION),
        `custom ${agent} resident (controlOtherSessions=${controlOtherSessions}) receives session-control guidance`,
      );
      assert.ok(
        residentStandingSection(customRun).includes(RESIDENT_SESSION_CONTROL_SECTION),
        `custom ${agent} resident restates session-control guidance after compaction`,
      );
    }
  }

  // 3. System resident (Copilot) and inspection-only resident (Bug Fix Inspector) do NOT receive it.
  const copilotShipped = BUILTIN_RESIDENTS.find((b) => b.id === builtinResidentProfileId("copilot"))!;
  const copilotRun = {
    profileId: copilotShipped.id,
    persona: null,
    runInstructions: "",
    settings: copilotShipped.settings,
  } as never;
  const copilotDelivered = composeResidentLaunch({ run: copilotRun, agent: "claude", runtime: "sdk" }, none).standing.text;
  assert.equal(copilotDelivered.includes(RESIDENT_SESSION_CONTROL_HEADING), false, "Copilot does not receive session-control request guidance");
  assert.equal(copilotDelivered.includes("request_session_control"), false, "Copilot prompt never names request_session_control");

  const inspectorShipped = BUILTIN_RESIDENTS.find((b) => b.id === builtinResidentProfileId("bug-fix-inspector"))!;
  const inspectorRun = {
    profileId: inspectorShipped.id,
    persona: null,
    runInstructions: "",
    settings: inspectorShipped.settings,
  } as never;
  const inspectorDelivered = composeResidentLaunch({ run: inspectorRun, agent: "claude", runtime: "sdk" }, none).standing.text;
  assert.equal(inspectorDelivered.includes(RESIDENT_SESSION_CONTROL_HEADING), false, "Bug Fix Inspector does not receive full session-control request guidance");
  assert.equal(inspectorDelivered.includes("request_session_control"), false, "inspection-only resident prompt never names request_session_control");

  // 4. Resident kind pre-approves request_session_control, while Copilot's system-resident list still excludes it.
  const residentTask = mkTask({ id: "resident-kind-task", kind: "resident" });
  const req = kindMissionMcpRequirement(residentTask, null, false, false);
  assert.ok(req?.tools.includes("request_session_control"), "resident kind pre-approves request_session_control");
  const systemReq = withSystemResidentTools(req, true);
  assert.equal(systemReq?.tools.includes("request_session_control"), false, "system resident still excludes request_session_control");
});
