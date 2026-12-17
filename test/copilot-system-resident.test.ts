import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { CopilotSupervisorDeps } from "../src/server/copilot/supervisor.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir } from "./temp-root.mjs";
import { deferred } from "./helpers/deferred.ts";
import { MISSION_TEST_MCP_DEPS } from "./helpers/mission-mcp-deps.ts";

// Copilot as a system resident (Phase 2): the single-live-run guard, overrides on its shipped
// defaults, and the supervisor that keeps it running. `ResidentManager.launch` runs against a real
// Registry, TaskManager and SQLite; only the dispatcher is a stand-in that binds a session or
// fails, as in `residents-launch.test.ts`. The supervisor's clock and timers are the test's.

ensureNativeStateLockAddon();

const home = tempDir("mission-copilot-system-resident-");
process.env.HARNESS_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { RESIDENT_LAUNCH_TASK_CREATE, TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ResidentManager, SYSTEM_RESIDENT_LAUNCH_REFUSAL } = await import("../src/server/residents/manager.ts");
const { residentLoopSettings } = await import("../src/server/residents/settings.ts");
const { dispatchSetting } = await import("../src/server/settings-dispatcher.ts");
const store = await import("../src/server/residents/store.ts");
const { openDb, getTask: getDurableTask, getTaskSessionClosure } = await import("../src/server/db.ts");
const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
const { getSdkSession, upsertSdkSession } = await import("../src/server/sdk/store.ts");
const { CopilotSupervisor, COPILOT_PROFILE_ID, COPILOT_RELAUNCH_DELAY_MS, COPILOT_RETRY_DELAYS_MS, COPILOT_SHORT_RUN_MS, COPILOT_UNAVAILABLE_RECHECK_MS } =
  await import("../src/server/copilot/supervisor.ts");
const { readSystemResidentSupervision, writeSystemResidentSupervision } = await import("../src/server/copilot/supervision-store.ts");
const { COPILOT_DIGEST_HASH } = await import("../src/server/copilot/knowledge.generated.ts");
const { copilotLaunchInputsHash } = await import("../src/server/copilot/supervisor.ts");
const { SERVICE_VERSION } = await import("../src/server/version.ts");
const LAUNCH_INPUTS_HASH = copilotLaunchInputsHash();
const flags = await import("../src/server/feature-flags/index.ts");
const { COPILOT_FLAG_ID, RESIDENT_LOOP_SETTINGS_FLAG_ID, RESIDENT_MODEL_FALLBACK_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { isSystemResident, residentLaunchInput } = await import("../src/shared/residents.ts");
const { residentHarnessesUnavailable } = await import("../src/server/residents/fallback.ts");
const { ResidentProfileOverridesSchema } = await import("../src/shared/resident-overrides.ts");
const { settingsFailure } = await import("../src/shared/settings-mcp.ts");

type Registry = InstanceType<typeof Registry>;
type Manager = InstanceType<typeof ResidentManager>;
type Supervisor = InstanceType<typeof CopilotSupervisor>;

const setFlag = (enabled: boolean) =>
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: COPILOT_FLAG_ID, enabled }).ok, true);

const managers: Manager[] = [];
const supervisors: Supervisor[] = [];
afterEach(async () => {
  for (const supervisor of supervisors.splice(0)) await supervisor.stop();
  for (const manager of managers.splice(0)) await manager.stop();
});

let clock = 1_000_000;
beforeEach(() => {
  openDb().exec(`DELETE FROM resident_runs; DELETE FROM resident_profile_revisions; DELETE FROM resident_profiles;
    DELETE FROM resident_profile_overrides; DELETE FROM system_resident_supervision;
    DELETE FROM session_work_cycles; DELETE FROM sdk_sessions; DELETE FROM tasks;`);
  setFlag(true);
  // `resident-model-fallback` is on by default, and this machine's Claude Code may be missing or
  // signed out, which would move Copilot to its fallback. The supervisor tests are about the
  // primary, so they switch the fallback off; the fallback tests below switch it on.
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: RESIDENT_MODEL_FALLBACK_FLAG_ID, enabled: false }).ok, true);
  clock = 1_000_000;
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, clock);
});

type DispatchMode = "start" | "fail";

type ManagerOptions = ConstructorParameters<typeof ResidentManager>[0];

function harness(mode: { current: DispatchMode } = { current: "start" }, availability?: ManagerOptions["availability"]) {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  (tasks as unknown as { dispatcher: { dispatch(id: string): Promise<void> } }).dispatcher = {
    async dispatch(id) {
      await Promise.resolve();
      const task = registry.getTask(id)!;
      if (mode.current === "fail") {
        registry.upsertTask({ ...task, status: "failed", error: "agent binary \"claude\" not found on PATH" });
        return;
      }
      upsertSdkSession({
        id: `sdk:${id}`, agent: task.agent, agentSessionId: null, cwd: `/private/${id}`, taskId: id,
        model: task.model, effort: task.effort, permissionMode: null, status: "starting", turnInProgress: true,
      });
      registry.upsertTask({ ...task, status: "running", sessionId: `sdk:${id}` });
    },
  };
  const residents = new ResidentManager({
    registry,
    createTask: (input, internal) => tasks.create(input, internal, RESIDENT_LAUNCH_TASK_CREATE),
    persona: (id) => BUILTIN_PERSONAS.find((persona) => persona.id === id) ?? null,
    launchResponseWaitMs: 5_000,
    now: () => clock,
    ...(availability ? { availability } : {}),
  });
  residents.start();
  managers.push(residents);
  return { registry, tasks, residents, mode };
}

type SupervisionOverrides = Partial<Pick<CopilotSupervisorDeps, "digestHash" | "stopSession" | "unavailable" | "runtimeStopped" | "requestStop">>;

/** A supervisor on the test's clock, with timers the test fires by hand. */
function supervise(h: ReturnType<typeof harness>, over: SupervisionOverrides = {}) {
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const completed: string[] = [];
  const closures: string[] = [];
  const flagListeners = new Set<() => void>();
  const loop = { pause: (_runId: string) => {} };
  const reserved = new Set<string>();
  const stopping = new Set<string>();
  const supervisor = new CopilotSupervisor({
    registry: h.registry,
    residents: h.residents,
    loop,
    hasOutstandingTurn: id => reserved.has(id),
    runtimeStopped: over.runtimeStopped ?? (async id => !stopping.has(id)),
    requestStop: over.requestStop ?? (() => false),
    completeTask: async (taskId, outcome, closure) => {
      const task = closure
        ? await h.tasks.completeReplacedResident(taskId, outcome, closure.sessionId, closure, closure.onClosureCommitted)
        : await h.tasks.complete(taskId, outcome);
      if (!task) return null;
      if (closure) closures.push(closure.sessionId);
      completed.push(`${taskId}:${outcome}`);
      return task;
    },
    enabled: () => flags.featureEnabled(COPILOT_FLAG_ID),
    onFlagsChanged: (listener) => { flagListeners.add(listener); return () => flagListeners.delete(listener); },
    digestHash: over.digestHash,
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => { (timer as unknown as { cleared: boolean }).cleared = true; },
    shutdownWait: { attempts: 1, intervalMs: 1 },
    stopSession: over.stopSession,
    unavailable: over.unavailable,
  });
  supervisors.push(supervisor);
  const pending = () => timers.filter((timer) => !timer.cleared);
  return {
    supervisor,
    loop,
    reserved,
    stopping,
    completed,
    closures,
    pending,
    /** Fire the one pending timer and let the attempt it starts settle. */
    async fire(): Promise<number> {
      const due = pending();
      assert.equal(due.length, 1, `expected one pending timer, found ${due.length}`);
      due[0]!.cleared = true;
      due[0]!.fn();
      await settle();
      return due[0]!.ms;
    },
    async flagChanged(): Promise<void> {
      for (const listener of flagListeners) listener();
      await settle();
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function runs(): { id: string; ended: boolean; failed: boolean; request: string; slot: string | null }[] {
  return (openDb().prepare(`SELECT id, ended_at, launch_state, launch_request_id, system_live_slot FROM resident_runs
    WHERE profile_id = ? ORDER BY created_at, rowid`).all(COPILOT_PROFILE_ID) as {
    id: string; ended_at: number | null; launch_state: string; launch_request_id: string; system_live_slot: string | null;
  }[]).map((row) => ({ id: row.id, ended: row.ended_at !== null, failed: row.launch_state === "failed", request: row.launch_request_id, slot: row.system_live_slot }));
}
const liveRuns = () => runs().filter((run) => !run.ended && !run.failed);

// ---- identity ----

test("Copilot is the one system resident, and only a builtin id with the system mark is one", () => {
  const copilot = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  assert.equal(isSystemResident(copilot), true);
  assert.deepEqual(
    BUILTIN_RESIDENTS.filter((builtin) => isSystemResident(builtin)).map((builtin) => builtin.id),
    [COPILOT_PROFILE_ID],
  );
  // An operator profile carrying the mark is not a system resident: the id must be a builtin's.
  assert.equal(isSystemResident({ id: "operator-profile", settings: copilot.settings }), false);
  assert.equal(copilot.settings.execution.model, "claude-sonnet-5-5");
  assert.equal(copilot.settings.execution.effort, "medium");
  assert.equal(copilot.settings.loop.spendCapUsd, 10);
  assert.equal(copilot.settings.mcp.inheritDefaults, false);
});

test("with the copilot flag off the profile is neither listed nor launchable", async () => {
  setFlag(false);
  assert.equal(store.getAvailableResidentProfile(COPILOT_PROFILE_ID), null);
  assert.equal(store.listLiveResidentProfiles().some((profile) => profile.id === COPILOT_PROFILE_ID), false);
  const h = harness();
  const outcome = await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "copilot:start:off" }, { systemLaunch: true });
  assert.equal(outcome.ok, false);
  assert.equal(!outcome.ok && "code" in outcome && outcome.code, "not_found");
});

// ---- the single live run ----

test("only the supervisor's launch starts Copilot: Dispatch, the dock and the launch route are refused", async () => {
  const h = harness();
  const outcome = await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "dock-click" });
  assert.equal(outcome.ok, false);
  assert.equal(!outcome.ok && "error" in outcome && outcome.error, SYSTEM_RESIDENT_LAUNCH_REFUSAL);
  assert.equal(runs().length, 0);
});

test("a second Copilot run is refused from every path while one is live, and allowed once it ends", async () => {
  const h = harness();
  const first = await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "copilot:start:a" }, { systemLaunch: true });
  assert.equal(first.ok, true, JSON.stringify(first));
  const live = liveRuns();
  assert.equal(live.length, 1);
  assert.equal(live[0]!.slot, COPILOT_PROFILE_ID);

  // A second launch with a new request id: the typed conflict naming the live run.
  const second = await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "copilot:start:b" }, { systemLaunch: true });
  assert.equal(second.ok, false);
  assert.equal(!second.ok && "code" in second && second.code, "system_resident_live");
  assert.equal(!second.ok && "runId" in second && second.runId, live[0]!.id);

  // A direct reservation, as any other path would write it, is refused by SQLite.
  const direct = store.reserveResidentRun({
    id: "direct", profileId: COPILOT_PROFILE_ID, profileRevision: 1, taskId: "direct-task", launchRequestId: "direct",
    launchInput: residentLaunchInput(null, ""), repoSpelling: "", persona: null, runInstructions: "", at: clock,
    systemLiveSlot: COPILOT_PROFILE_ID,
  });
  assert.deepEqual(direct, { reserved: false, systemLive: live[0]!.id });
  assert.equal(liveRuns().length, 1);

  // Once the run ends its slot is free.
  h.residents.endRun(live[0]!.id);
  assert.equal(store.liveSystemResidentRunId(COPILOT_PROFILE_ID), null);
  const third = await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "copilot:start:c" }, { systemLaunch: true });
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.equal(liveRuns().length, 1);
});

test("a failed launch frees the slot", async () => {
  const h = harness({ current: "fail" });
  await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "copilot:start:fail" }, { systemLaunch: true });
  await settle();
  assert.equal(runs()[0]!.failed, true);
  assert.equal(store.liveSystemResidentRunId(COPILOT_PROFILE_ID), null);
});

// ---- overrides ----

test("an override changes only the fields it states, and Reset to defaults removes them all", () => {
  const h = harness();
  const before = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  const saved = h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, before.revision, { loop: { spendCapUsd: 4 } });
  assert.equal(saved.ok, true, saved.ok ? "" : saved.error);
  const after = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.settings.loop.spendCapUsd, 4);
  assert.deepEqual({ ...after.settings.loop, spendCapUsd: 10 }, before.settings.loop, "every other loop field keeps its default");
  assert.equal(after.settings.identity.system, true, "an override never drops the system mark");
  assert.deepEqual(h.residents.profileOverrides(COPILOT_PROFILE_ID)?.overrides, { loop: { spendCapUsd: 4 } });

  // A stale revision is refused, compare-and-set.
  const stale = h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, before.revision, { loop: { spendCapUsd: 5 } });
  assert.equal(stale.ok, false);
  assert.equal(!stale.ok && stale.status, 409);

  const reset = h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, after.revision, null);
  assert.equal(reset.ok, true);
  const restored = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  assert.deepEqual(restored.settings, before.settings);
  assert.equal(store.readResidentProfileOverrides(COPILOT_PROFILE_ID), null);
});

test("an override that matches a default still moves the save token, so an older view cannot replace it", () => {
  const h = harness();
  const profile = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  const opened = h.residents.profileOverrides(COPILOT_PROFILE_ID)!;
  assert.equal(opened.overridesRevision, 0);
  // A states the shipped spend cap explicitly: the settings, and so the profile revision, stay put.
  const a = h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, profile.revision, { loop: { spendCapUsd: profile.settings.loop.spendCapUsd } }, opened.overridesRevision);
  assert.equal(a.ok && a.changed, false);
  assert.equal(store.getResidentProfile(COPILOT_PROFILE_ID)!.revision, profile.revision);
  assert.equal(h.residents.profileOverrides(COPILOT_PROFILE_ID)!.overridesRevision, 1);
  // B opened the editor before A saved: same profile revision, older overrides revision.
  const b = h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, profile.revision, { loop: { delaySeconds: 3600 } }, opened.overridesRevision);
  assert.equal(b.ok, false);
  assert.equal(!b.ok && b.status, 409);
  assert.deepEqual(h.residents.profileOverrides(COPILOT_PROFILE_ID)!.overrides, { loop: { spendCapUsd: profile.settings.loop.spendCapUsd } });
  const bReset = h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, profile.revision, null, opened.overridesRevision);
  assert.equal(bReset.ok, false);
  // With the current token the reset goes through.
  assert.equal(h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, profile.revision, null, 1).ok, true);
  assert.equal(h.residents.profileOverrides(COPILOT_PROFILE_ID)!.overridesRevision, 0);
});

test("an effort-only override keeps following a newly shipped model, and a model override stores its harness", () => {
  const h = harness();
  const profile = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  assert.equal(h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, profile.revision, { execution: { effort: "high" } }).ok, true);
  assert.deepEqual(store.readResidentProfileOverrides(COPILOT_PROFILE_ID)?.overrides, { execution: { effort: "high" } });

  // The next release ships another default model: the effort override survives, the model follows.
  const upgraded = BUILTIN_RESIDENTS.map((builtin) => builtin.id !== COPILOT_PROFILE_ID ? builtin : {
    ...builtin, settings: { ...builtin.settings, execution: { ...builtin.settings.execution, model: "claude-opus-5-5" } },
  });
  store.reconcileBuiltinResidentProfiles(upgraded, clock + 1);
  const after = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  assert.equal(after.settings.execution.model, "claude-opus-5-5");
  assert.equal(after.settings.execution.effort, "high");

  // A model override is stored with the harness it names, so a later harness default cannot split them.
  assert.equal(h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, after.revision, { execution: { model: "claude-haiku-5-5" } }).ok, true);
  assert.deepEqual(store.readResidentProfileOverrides(COPILOT_PROFILE_ID)?.overrides, {
    execution: { model: "claude-haiku-5-5", agent: "claude" },
  });
});

test("an upgrade keeps overrides applied over the new defaults", () => {
  const h = harness();
  const profile = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  assert.equal(h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, profile.revision, { instructions: { markdown: "Answer in French." } }).ok, true);
  const upgraded = BUILTIN_RESIDENTS.map((builtin) => builtin.id !== COPILOT_PROFILE_ID ? builtin : {
    ...builtin, settings: { ...builtin.settings, loop: { ...builtin.settings.loop, spendCapUsd: 12 } },
  });
  store.reconcileBuiltinResidentProfiles(upgraded, clock + 1);
  const after = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  assert.equal(after.settings.instructions.markdown, "Answer in French.");
  assert.equal(after.settings.loop.spendCapUsd, 12);
  // Reconciling again with nothing new writes no revision.
  store.reconcileBuiltinResidentProfiles(upgraded, clock + 2);
  assert.equal(store.getResidentProfile(COPILOT_PROFILE_ID)!.revision, after.revision);
});

test("overrides refuse what they may not change, and other built-ins still refuse edits", () => {
  const h = harness();
  assert.equal(ResidentProfileOverridesSchema.safeParse({ loop: { prompt: "do more" } }).success, false);
  assert.equal(ResidentProfileOverridesSchema.safeParse({ persona: { personaId: "" } }).success, false);
  assert.equal(ResidentProfileOverridesSchema.safeParse({ authority: { controlOtherSessions: true } }).success, false);
  // A delay outside the shipped bounds is refused, because the bounds are not overridable.
  const profile = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  const tooOften = h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, profile.revision, { loop: { delaySeconds: 60 } });
  assert.equal(tooOften.ok, false);
  assert.equal(!tooOften.ok && tooOften.status, 400);

  // Settings that could not launch are refused before they are stored, not saved and then logged.
  const missing = h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, profile.revision, {
    mcp: { selected: [{ source: "custom", id: "00000000-0000-4000-8000-000000000000" }] },
  });
  assert.equal(missing.ok, false);
  assert.equal(!missing.ok && missing.status, 400);
  assert.match(!missing.ok ? missing.error : "", /custom MCP server no longer exists/);
  assert.equal(h.residents.profileOverrides(COPILOT_PROFILE_ID)?.overrides.mcp, undefined);
  assert.equal(store.getResidentProfile(COPILOT_PROFILE_ID)!.revision, profile.revision);

  const shepherd = store.getResidentProfile("builtin:agent-shepherd")!;
  const edit = h.residents.updateProfile(shepherd.id, shepherd.revision, shepherd.settings);
  assert.equal(edit.ok, false);
  const overrides = h.residents.writeProfileOverrides(shepherd.id, shepherd.revision, { loop: { spendCapUsd: 1 } });
  assert.equal(overrides.ok, false);
  assert.equal(!overrides.ok && overrides.status, 409);
  assert.equal(h.residents.profileOverrides(shepherd.id), null);
});

// ---- built-in tools ----

test("Copilot runs only on a harness that can withhold its built-in tools", async () => {
  const h = harness();
  const profile = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  const codex = h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, profile.revision, { execution: { agent: "codex" } });
  assert.equal(codex.ok, false);
  assert.equal(!codex.ok && codex.status, 400);
  assert.match(!codex.ok ? codex.error : "", /built-in tools cannot be limited/);
  assert.equal(h.residents.profileOverrides(COPILOT_PROFILE_ID)?.overrides.execution, undefined);
  // The launch check refuses it too, so a profile written any other way cannot start.
  const onCodex = { ...profile.settings, execution: { ...profile.settings.execution, agent: "codex" as const, model: null } };
  assert.match(h.residents.settingsProblem(onCodex) ?? "", /built-in tools cannot be limited/);
  // Its fallback may run on Codex, inside a read-only sandbox (Phase 5), but not on a harness with neither.
  assert.equal(h.residents.settingsProblem(onCodex, "fallback"), null);
  const { systemResidentHarnessProblem } = await import("../src/server/residents/launch.ts");
  assert.equal(systemResidentHarnessProblem("codex", "fallback"), null);
  assert.match(systemResidentHarnessProblem("codex") ?? "", /built-in tools cannot be limited/);
  assert.match(systemResidentHarnessProblem("pi", "fallback") ?? "", /nor held in a read-only sandbox/);
  // Only a system resident is held to it.
  const shepherd = store.getResidentProfile("builtin:agent-shepherd")!;
  const ordinary = { ...shepherd.settings, execution: { ...shepherd.settings.execution, agent: "codex" as const, model: null } };
  assert.doesNotMatch(h.residents.settingsProblem(ordinary) ?? "", /built-in tools/);
});

const seededRunId = (taskId: string): string =>
  (openDb().prepare("SELECT id FROM resident_runs WHERE task_id = ? AND ended_at IS NULL").get(taskId) as { id: string }).id;

test("a system resident's run keeps only tool search among its built-ins and never reopens in a terminal", async () => {
  const { residentSystemBoundaryForTask } = await import("../src/server/residents/launch.ts");
  const { resumeContext, SYSTEM_RESIDENT_TERMINAL_REFUSAL } = await import("../src/server/resume-context.ts");
  const { prepareTerminalResume } = await import("../src/server/harness/resume.ts");
  const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
  seedResidentRun("copilot-task");
  seedResidentRun("shepherd-task", "builtin:agent-shepherd");
  const copilotRun = seededRunId("copilot-task");
  assert.deepEqual(await residentSystemBoundaryForTask("claude", "copilot-task"), { kind: "builtin-tools", runId: copilotRun, builtinTools: ["ToolSearch"] });
  await assert.rejects(residentSystemBoundaryForTask("codex", "copilot-task"), /built-in tools cannot be limited/);
  assert.equal(await residentSystemBoundaryForTask("claude", "shepherd-task"), undefined);
  assert.equal(await residentSystemBoundaryForTask("claude", null), undefined);
  // On its fallback, Codex holds them in a read-only sandbox instead (Phase 5); Pi can do neither.
  openDb().prepare("UPDATE resident_runs SET execution_slot = 'fallback' WHERE task_id = 'copilot-task'").run();
  assert.deepEqual(await residentSystemBoundaryForTask("codex", "copilot-task"), { kind: "read-only-sandbox", runId: copilotRun });
  await assert.rejects(residentSystemBoundaryForTask("pi", "copilot-task"), /nor held in a read-only sandbox/);
  openDb().prepare("UPDATE resident_runs SET execution_slot = 'primary' WHERE task_id = 'copilot-task'").run();

  const { mkTask } = await import("./helpers/session-fixture.ts");
  const task = (id: string) => mkTask({ id, kind: "resident", agent: "claude" });
  const source = { id: "sdk-copilot", agent: "claude" as const, agentSessionId: "thread", cwd: home, runtime: "sdk" as const, permissionMode: null };
  const copilot = resumeContext(source as never, task("copilot-task"), false, false);
  assert.equal(copilot.terminalRefusal, SYSTEM_RESIDENT_TERMINAL_REFUSAL);
  await assert.rejects(prepareTerminalResume(source as never, copilot), /cannot continue in a terminal/);
  assert.equal(resumeContext(source as never, task("shepherd-task"), false, false).terminalRefusal, null);
});

// ---- the supervisor ----

test("the supervisor starts Copilot once, and relaunches a minute after a run ends", async () => {
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  assert.equal(liveRuns().length, 1);
  assert.match(liveRuns()[0]!.request, /^copilot:start:/);
  assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.runDigestHash, LAUNCH_INPUTS_HASH);

  // The run ends after a while: a relaunch is due in a minute, not before.
  clock += COPILOT_SHORT_RUN_MS + 1;
  h.residents.endRun(liveRuns()[0]!.id);
  await settle();
  assert.equal(liveRuns().length, 0);
  assert.equal(s.pending()[0]?.ms, COPILOT_RELAUNCH_DELAY_MS);
  await s.fire();
  assert.equal(liveRuns().length, 1);
  assert.match(liveRuns()[0]!.request, /^copilot:relaunch:/);
});

test("consecutive failures back off at five and fifteen minutes, then stop with the reason", async () => {
  const h = harness({ current: "fail" });
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.failures, 1);
  assert.equal(await s.fire(), COPILOT_RETRY_DELAYS_MS[0]);
  assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.failures, 2);
  assert.equal(await s.fire(), COPILOT_RETRY_DELAYS_MS[1]);
  const stopped = readSystemResidentSupervision(COPILOT_PROFILE_ID)!;
  assert.equal(stopped.failures, 3);
  assert.match(stopped.stoppedReason ?? "", /stopped relaunching after 3 failed attempts/);
  assert.match(stopped.stoppedReason ?? "", /not found on PATH/);
  assert.equal(s.pending().length, 0, "nothing more is scheduled");
  assert.equal(s.supervisor.status().stoppedReason, stopped.stoppedReason);
  assert.equal(runs().filter((run) => run.failed).length, 3);
});

test("with no harness that can run it, Copilot pauses with the reason: no run, no task, no failure, and it checks again", async () => {
  const h = harness();
  const reason: { current: string | null } = { current: "Claude Code not installed" };
  const s = supervise(h, { unavailable: async () => reason.current });
  s.supervisor.start();
  await settle();
  assert.equal(runs().length, 0, "nothing is launched");
  assert.equal(h.registry.listTasks().length, 0, "no task is created");
  let status = s.supervisor.status();
  assert.deepEqual([status.unavailableReason, status.failures, status.stoppedReason], ["Claude Code not installed", 0, null]);
  // It checks again on its own every 15 minutes, still counting no failure.
  assert.equal(await s.fire(), COPILOT_UNAVAILABLE_RECHECK_MS);
  assert.equal(runs().length, 0);
  assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.failures ?? 0, 0);
  assert.equal(s.pending()[0]?.ms, COPILOT_UNAVAILABLE_RECHECK_MS);
  // The console's Try again checks too, and answers the reason.
  const refused = await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart");
  assert.deepEqual(refused, { ok: false, error: "Copilot cannot start: Claude Code not installed." });
  // Claude Code is set up and Setup checks the machine: Copilot launches at once, not in 15 minutes.
  reason.current = null;
  s.supervisor.harnessesChecked();
  await settle();
  assert.equal(liveRuns().length, 1);
  status = s.supervisor.status();
  assert.deepEqual([status.unavailableReason, status.failures], [null, 0]);
});

test("a flag change during a readiness check rechecks before the pause timer expires", async () => {
  const h = harness();
  let finishProbe!: (reason: string) => void;
  const probe = new Promise<string>(resolve => { finishProbe = resolve; });
  let calls = 0;
  const s = supervise(h, { unavailable: async () => ++calls === 1 ? probe : "both signed out" });
  s.supervisor.start();
  await settle();
  assert.equal(calls, 1);
  await s.flagChanged();
  finishProbe("primary signed out");
  await settle();
  assert.equal(s.supervisor.status().unavailableReason, "both signed out");
  assert.equal(s.pending().length, 1);
  assert.equal(runs().length, 0);
});

test("a readiness check still running when shutdown begins or the flag goes off launches nothing", async () => {
  for (const interrupt of ["shutdown", "flag off"] as const) {
    const h = harness();
    let answer!: (reason: string | null) => void;
    const s = supervise(h, { unavailable: () => new Promise<string | null>((resolve) => { answer = resolve; }) });
    s.supervisor.start();
    await settle();
    const stopping = interrupt === "shutdown" ? s.supervisor.stop() : (setFlag(false), Promise.resolve());
    answer(null);
    await stopping;
    await settle();
    assert.equal(runs().length, 0, `${interrupt}: the answer that arrives after it starts no run`);
    assert.equal(h.registry.listTasks().length, 0, `${interrupt}: and no task`);
    setFlag(true);
  }
});

test("a Setup check while Copilot can run starts nothing extra", async () => {
  const h = harness();
  const s = supervise(h, { unavailable: async () => null });
  s.supervisor.start();
  await settle();
  assert.equal(liveRuns().length, 1);
  s.supervisor.harnessesChecked();
  await settle();
  assert.equal(runs().length, 1);
});

test("Copilot's readiness asks the fallback only while its preview is on", async () => {
  const profile = store.getAvailableResidentProfile(COPILOT_PROFILE_ID)!;
  const missing = new Set<string>(["claude"]);
  const availability = {
    present: async (agent: string) => !missing.has(agent),
    accountProblem: async () => null,
    verifyResidentWorkspace: async () => true,
    usageBlockedUntil: async () => null,
  } as unknown as Parameters<typeof residentHarnessesUnavailable>[1];
  assert.equal(await residentHarnessesUnavailable(profile.settings, availability, false), "Claude Code not installed");
  assert.equal(await residentHarnessesUnavailable(profile.settings, availability, true), null, "Codex can run it");
  missing.add("codex");
  assert.equal(await residentHarnessesUnavailable(profile.settings, availability, true), "Claude Code not installed, and its fallback Codex not installed");
  missing.clear();
  assert.equal(await residentHarnessesUnavailable(profile.settings, availability, false), null);
});

test("a run that ends right after it starts counts as a failure rather than relaunching each minute", async () => {
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  h.residents.endRun(liveRuns()[0]!.id);
  await settle();
  assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.failures, 1);
  assert.equal(s.pending()[0]?.ms, COPILOT_RETRY_DELAYS_MS[0]);
});

test("a restart completes the replaced run's task and leaves exactly one run", async () => {
  const { s, run: first } = await idleCopilot();
  clock += COPILOT_SHORT_RUN_MS + 1;
  const restarted = await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart");
  assert.deepEqual(restarted, { ok: true });
  await settle();
  assert.equal(liveRuns().length, 1);
  assert.notEqual(liveRuns()[0]!.id, first.id);
  assert.match(liveRuns()[0]!.request, /^copilot:restart:/);
  assert.equal(s.completed.length, 1, "the replaced run's task is completed, not left for the operator");
});

test("a reset stops the ended run's session, which completing its task leaves open, before clearing state", async () => {
  const h = harness();
  const stopped: string[] = [];
  const s = supervise(h, {
    stopSession: async (sessionId) => {
      stopped.push(sessionId);
      const row = getSdkSession(sessionId)!;
      upsertSdkSession({
        id: row.id, agent: row.agent ?? "claude", agentSessionId: row.agentSessionId, cwd: row.cwd, taskId: row.taskId,
        model: row.model, effort: row.effort, permissionMode: row.permissionMode, status: "exited", turnInProgress: false,
      });
    },
  });
  s.supervisor.start();
  await settle();
  const first = liveRuns()[0]!;
  const session = h.registry.getTask(store.getResidentRun(first.id)!.run.taskId)!.sessionId!;
  clock += COPILOT_SHORT_RUN_MS + 1;
  assert.deepEqual(await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "reset", { resetState: true }), { ok: true });
  assert.deepEqual(stopped, [session]);
  assert.equal(liveRuns().length, 1);
  assert.notEqual(liveRuns()[0]!.id, first.id);
});

test("Reset State continues in order when a listener throws after commit before ResidentManager", async t => {
  const { setSdkSessionStatus } = await import("../src/server/sdk/store.ts");
  const h = harness();
  const steps: string[] = [];
  const s = supervise(h, {
    stopSession: async id => {
      steps.push(`stop ${id}`);
      setSdkSessionStatus(id, "exited");
    },
  });
  s.supervisor.start();
  await settle();
  const first = liveRuns()[0]!;
  const taskId = store.getResidentRun(first.id)!.run.taskId;
  const sessionId = h.registry.getTask(taskId)!.sessionId!;
  const reset = h.residents.resetState.bind(h.residents);
  t.mock.method(h.residents, "resetState", async (id: string) => {
    await reset(id);
    steps.push("reset");
  });
  const listener = (event: import("../src/shared/types.ts").ServerEvent) => {
    if (event.type === "task_upsert" && event.task.id === taskId && event.task.status === "done") {
      steps.push("publish");
      throw new Error("reset publication refused before ResidentManager");
    }
    if (event.type === "resident_run_remove" && event.id === first.id) steps.push("release");
    if (event.type === "task_upsert" && event.task.id !== taskId && event.task.status === "running") steps.push("launch");
  };
  h.registry.prependListener("event", listener);
  t.after(() => { h.registry.off("event", listener); });
  const result = await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "reset", { resetState: true });
  await settle();
  assert.equal(getDurableTask(taskId)?.outcome, "Restarted with its state reset.");
  assert.equal(recordedClosure(taskId), undefined);
  assert.deepEqual(steps, ["publish", "release", `stop ${sessionId}`, "reset", "launch"]);
  assert.deepEqual(result, { ok: true });
  assert.equal(liveRuns().length, 1);
  assert.notEqual(liveRuns()[0]!.id, first.id);
  assert.equal(s.pending().length, 0);
});

test("a reset also stops the session an earlier ended run left open, such as one turning the flag off completed", async () => {
  const h = harness();
  const stopped: string[] = [];
  const s = supervise(h, {
    stopSession: async (sessionId) => {
      stopped.push(sessionId);
      const row = getSdkSession(sessionId)!;
      upsertSdkSession({
        id: row.id, agent: row.agent ?? "claude", agentSessionId: row.agentSessionId, cwd: row.cwd, taskId: row.taskId,
        model: row.model, effort: row.effort, permissionMode: row.permissionMode, status: "exited", turnInProgress: false,
      });
    },
  });
  s.supervisor.start();
  await settle();
  const sessionOf = (runId: string) => h.registry.getTask(store.getResidentRun(runId)!.run.taskId)!.sessionId!;
  const first = liveRuns()[0]!;
  clock += COPILOT_SHORT_RUN_MS + 1;
  setFlag(false);
  await s.flagChanged();
  assert.equal(liveRuns().length, 0);
  setFlag(true);
  await s.flagChanged();
  assert.deepEqual(stopped, []);
  const second = liveRuns()[0]!;
  clock += COPILOT_SHORT_RUN_MS + 1;
  assert.deepEqual(await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "reset", { resetState: true }), { ok: true });
  assert.deepEqual(stopped, [sessionOf(second.id), sessionOf(first.id)]);
  assert.equal(liveRuns().length, 1);
});

test("a restart while the relaunch timer is armed cancels it, so only one replacement starts", async () => {
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const first = liveRuns()[0]!;
  // The run ends on its own after a healthy stretch, which arms the relaunch.
  clock += COPILOT_SHORT_RUN_MS + 1;
  h.residents.endRun(first.id);
  await settle();
  assert.equal(liveRuns().length, 0);
  const armed = s.pending();
  assert.equal(armed.length, 1);
  assert.equal(armed[0]!.ms, COPILOT_RELAUNCH_DELAY_MS);
  // An operator restart lands before the timer fires.
  assert.deepEqual(await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart"), { ok: true });
  await settle();
  assert.equal(liveRuns().length, 1);
  assert.equal(armed[0]!.cleared, true, "the restart cancelled the armed relaunch");
  assert.equal(s.pending().length, 0);
  // Even a timer that fires late finds the live run and launches nothing.
  armed[0]!.fn();
  await settle();
  assert.equal(liveRuns().length, 1);
  assert.equal(runs().length, 2);
});

test("a restart whose replacement is refused answers the refusal, and its retry stays scheduled", async () => {
  const { h, s } = await idleCopilot();
  clock += COPILOT_SHORT_RUN_MS + 1;
  h.mode.current = "fail";
  const restarted = await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart");
  assert.equal(restarted.ok, false);
  assert.match(!restarted.ok ? restarted.error : "", /not found on PATH/);
  await settle();
  assert.equal(liveRuns().length, 0);
  assert.equal(s.pending()[0]?.ms, COPILOT_RETRY_DELAYS_MS[0], "the background retry is still scheduled");
});

test("a restart for a revision the profile has moved past ends nothing", async () => {
  const { s, run: first } = await idleCopilot();
  const revision = store.getResidentProfile(COPILOT_PROFILE_ID)!.revision;
  const refused = await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart", { runId: first.id, expectedRevision: revision - 1 });
  assert.equal(refused.ok, false);
  assert.match(!refused.ok ? refused.error : "", /now at revision/);
  assert.equal(liveRuns()[0]?.id, first.id);
  assert.equal(s.completed.length, 0);
  // Naming the current revision restarts it.
  assert.deepEqual(await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart", { runId: first.id, expectedRevision: revision }), { ok: true });
  await settle();
  assert.notEqual(liveRuns()[0]?.id, first.id);
});

test("an idle action checks again on its turn: a flag turned back on keeps the run", async () => {
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const run = liveRuns()[0]!;
  const internals = s.supervisor as unknown as { waitingForIdle: { kind: "complete" } | null; tryIdleAction(): void };
  // The run looked idle with the flag off, so its completion was queued...
  setFlag(false);
  internals.waitingForIdle = { kind: "complete" };
  internals.tryIdleAction();
  // ...and the flag came back on before that completion's turn.
  setFlag(true);
  await settle();
  assert.equal(liveRuns()[0]?.id, run.id);
  assert.equal(s.completed.length, 0);
});

test("an idle action queued before stop() ends nothing once supervision has stopped", async () => {
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const run = liveRuns()[0]!;
  const internals = s.supervisor as unknown as { waitingForIdle: { kind: "complete" } | null; tryIdleAction(): void };
  setFlag(false);
  internals.waitingForIdle = { kind: "complete" };
  internals.tryIdleAction();
  await s.supervisor.stop();
  setFlag(true);
  assert.equal(liveRuns()[0]?.id, run.id);
  assert.equal(s.completed.length, 0);
});

test("a restart queued before stop() ends nothing", async () => {
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const run = liveRuns()[0]!;
  const restarting = s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart");
  const stopping = s.supervisor.stop();
  const restarted = await restarting;
  await stopping;
  assert.equal(restarted.ok, false);
  assert.equal(liveRuns()[0]?.id, run.id);
  assert.equal(s.completed.length, 0);
});

test("a flag turned off behind a queued restart still completes the run once that restart steps aside", async () => {
  const { s, run, session } = await idleCopilot();
  const internals = s.supervisor as unknown as {
    waitingForIdle: { kind: "restart"; stale: boolean; target: { runId: string; sessionId: string } };
    tryIdleAction(): void;
    reconcile(reason: string): Promise<void>;
  };
  // A reconcile is queued, then a captured restart behind it, and the flag turns off before
  // either runs: the reconcile asks for a completion while the restart still holds the action.
  void internals.reconcile("relaunch");
  internals.waitingForIdle = { kind: "restart", stale: true, target: { runId: run.id, sessionId: session.id } };
  internals.tryIdleAction();
  setFlag(false);
  await settle();
  assert.equal(liveRuns().length, 0, "the pending completion ended the run");
  assert.equal(s.completed.length, 1);
});

test("a supervisor step that throws is logged, never left as an unhandled rejection", async (t) => {
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => { process.off("unhandledRejection", onUnhandled); });
  const errors = t.mock.method(console, "error", () => {});
  const internals = s.supervisor as unknown as {
    deps: { enabled: () => boolean };
    waitingForIdle: { kind: "complete" } | null;
    tryIdleAction(): void;
  };
  const enabled = internals.deps.enabled;
  internals.deps.enabled = () => { throw new Error("the database is locked"); };
  try {
    // A queued idle action, and a reconcile from a flag change, both reach the throw.
    internals.waitingForIdle = { kind: "complete" };
    internals.tryIdleAction();
    await s.flagChanged();
    await settle();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    internals.deps.enabled = enabled;
  }
  assert.deepEqual(unhandled, []);
  assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).includes("supervisor step failed")));
});

test("two restarts of the same run leave its first replacement running", async () => {
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const first = liveRuns()[0]!;
  clock += COPILOT_SHORT_RUN_MS + 1;
  const task = h.registry.getTask(store.getResidentRun(first.id)!.run.taskId)!;
  h.registry.registerSdkSession({
    id: task.sessionId!, taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
    agentSessionId: "copilot-before-restart", initialState: "idle",
  });
  // Both requests named the first run while it was live; they settle one after the other.
  const [one, two] = await Promise.all([
    s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart", { runId: first.id }),
    s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart", { runId: first.id }),
  ]);
  assert.deepEqual([one, two], [{ ok: true }, { ok: true }]);
  await settle();
  assert.equal(liveRuns().length, 1);
  assert.notEqual(liveRuns()[0]!.id, first.id);
  assert.equal(runs().length, 2, "the second request did not end the replacement and launch a third run");
  assert.equal(s.completed.length, 1);
  assert.deepEqual(s.closures, [task.sessionId]);
});

test("Copilot's tasks stay marked and out of the line summary after a restart ends their run, and after a failed launch", async () => {
  const { getTask, systemResidentTaskIds } = await import("../src/server/db.ts");
  const taskOf = (runId: string) =>
    (openDb().prepare("SELECT task_id FROM resident_runs WHERE id = ?").get(runId) as { task_id: string }).task_id;
  const { h, s, run: first } = await idleCopilot();
  clock += COPILOT_SHORT_RUN_MS + 1;
  assert.deepEqual(await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart"), { ok: true });
  await settle();
  const ended = taskOf(first.id);
  const live = taskOf(liveRuns()[0]!.id);
  // The replaced run is gone from the live runs, yet its done task keeps the mark: in the
  // registry the dashboard is fed from, and on a fresh load from the database.
  assert.equal(h.registry.listResidentRuns().some((run) => run.taskId === ended), false);
  assert.equal(h.registry.getTask(ended)?.status, "done");
  assert.equal(h.registry.getTask(ended)?.systemResident, true);
  assert.equal(getTask(ended)?.systemResident, true);
  assert.equal(h.registry.getTask(live)?.systemResident, true);

  // A launch that fails leaves a failed task, marked the same way.
  registerIdleCopilot(h, liveRuns()[0]!.id);
  h.mode.current = "fail";
  clock += COPILOT_SHORT_RUN_MS + 1;
  await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart");
  await settle();
  const failed = runs().find((run) => run.failed)!;
  assert.ok(failed, "the restart's launch failed");
  assert.equal(h.registry.getTask(taskOf(failed.id))?.status, "failed");
  assert.equal(h.registry.getTask(taskOf(failed.id))?.systemResident, true);

  // Another resident's task carries no mark.
  const { seedResidentRun } = await import("./helpers/system-resident-run.ts");
  seedResidentRun("shepherd-task", "builtin:agent-shepherd");
  assert.equal(systemResidentTaskIds().has("shepherd-task"), false);

  // The line summary is what it would be with none of Copilot's tasks: they are left out, live,
  // ended or failed alike.
  for (const id of s.closures) h.registry.applyDriverEvent(id, { kind: "exited", reason: "closed", resumable: false });
  const copilotTasks = [ended, live, taskOf(failed.id)];
  const summary = JSON.stringify(h.registry.lineSummaryNow(clock));
  const tasks = (h.registry as unknown as { tasks: Map<string, unknown> }).tasks;
  for (const id of copilotTasks) tasks.delete(id);
  assert.equal(summary, JSON.stringify(h.registry.lineSummaryNow(clock)));
});

test("a request id stored before a crash is replayed, so the retry adopts the run instead of starting another", async () => {
  const h = harness();
  writeSystemResidentSupervision(COPILOT_PROFILE_ID, { requestId: "copilot:start:before-crash", requestReason: "start" }, clock);
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  assert.equal(liveRuns().length, 1);
  assert.equal(liveRuns()[0]!.request, "copilot:start:before-crash");
  assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.requestId, null);
});

test("startup leaves a matching run with no restored SDK session to resident recovery", async () => {
  const h = harness();
  const live = await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "copilot:start:other" }, { systemLaunch: true });
  assert.equal(live.ok, true);
  writeSystemResidentSupervision(COPILOT_PROFILE_ID, { runId: liveRuns()[0]!.id, runDigestHash: LAUNCH_INPUTS_HASH }, clock);
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  assert.equal(runs().length, 1);
  assert.equal(s.completed.length, 0);
});

test("Copilot enforces its cadence bounds through mission_settings and adopts a schedule-only revision without a restart", async t => {
  const setSchedules = (enabled: boolean) => assert.equal(flags.applyFeatureFlagIntent({
    kind: "flag", id: RESIDENT_LOOP_SETTINGS_FLAG_ID, enabled,
  }).ok, true);
  setSchedules(true);
  t.after(() => setSchedules(false));
  const h = harness();
  const defaults = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  assert.ok(h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, defaults.revision, {
    loop: { spendCapUsd: 4 }, teachingLevel: "advanced",
  }).ok);
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const live = liveRuns()[0]!;
  const task = h.registry.getTask(store.getResidentRun(live.id)!.run.taskId)!;
  const session = h.registry.registerSdkSession({
    id: `sdk:${task.id}`, taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
    agentSessionId: "native-copilot", initialState: "idle",
  });
  h.registry.upsertTask({ ...task, sessionId: session.id });

  const profile = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  const overrides = store.readResidentProfileOverrides(profile.id);
  const run = store.getResidentRun(live.id);
  const schedule = { ...profile.settings.schedule, enabled: true, timeZone: "UTC" };
  const key = `residents.${profile.id}.loopSchedule`;
  const catalog = () => residentLoopSettings(h.residents, h.registry, session.id);
  const get = () => dispatchSetting({ operation: "get", key }, catalog(), () => null);
  const before = get();
  assert.ok(before.ok && before.operation === "get" && before.version);
  const set = (value: typeof schedule & { delaySeconds: number }) =>
    dispatchSetting({ operation: "set", key, expectedVersion: before.version, value }, catalog(), () => null);

  const descriptor = catalog().find(entry => entry.key === key);
  assert.ok(descriptor?.access === "read-write" && descriptor.replacement === "composite");
  const outsideBounds = { ...schedule, delaySeconds: 60 };
  assert.ok(descriptor.schema.safeParse(outsideBounds).success);
  assert.deepEqual(set(outsideBounds), settingsFailure("invalid_value"));
  assert.deepEqual(store.getResidentProfile(profile.id), profile);
  assert.deepEqual(store.readResidentProfileOverrides(profile.id), overrides);
  assert.deepEqual(store.getResidentRun(live.id), run);
  assert.deepEqual(get(), before);

  const delaySeconds = 172_800;
  const allowed = { ...schedule, delaySeconds };
  assert.deepEqual(set(allowed), { ok: true, operation: "set", key, value: allowed });
  assert.equal(store.getResidentProfile(profile.id)?.revision, profile.revision + 1);
  const after = get();
  assert.ok(after.ok && after.operation === "get" && after.version);
  assert.notEqual(after.version, before.version);
  assert.deepEqual(after.value, allowed);
  assert.deepEqual(store.readResidentProfileOverrides(profile.id)?.overrides, {
    loop: { spendCapUsd: 4, delaySeconds }, schedule: { enabled: true, timeZone: "UTC" }, teachingLevel: "advanced",
  });
  assert.deepEqual(store.getResidentRun(live.id)?.run.settings.schedule, schedule);
  assert.equal(store.getResidentRun(live.id)?.run.settings.loop.delaySeconds, delaySeconds);
  await s.flagChanged();
  assert.equal(s.supervisor.status().waitingForIdle, null);
  assert.deepEqual(liveRuns(), [live]);
  assert.deepEqual(s.completed, []);
});

test("setting the saved Copilot schedule catches up a live run after re-enabling the preview", async t => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  const { completeResidentGeneration } = await import("../src/server/residents/loop-store.ts");
  const setPreview = overrideFeatureFlag(t, RESIDENT_LOOP_SETTINGS_FLAG_ID, false);
  const h = harness();
  const launch = await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "copilot:start:saved-schedule" }, { systemLaunch: true });
  assert.ok(launch.ok && launch.result.state === "launched");
  const runId = launch.result.run.id;
  const profile = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  const run = () => store.getResidentRun(runId)!.run;
  assert.ok(completeResidentGeneration(runId, 1, clock));
  assert.equal(run().nextWakeAt, clock + profile.settings.loop.delaySeconds * 1000);

  const schedule = { ...profile.settings.schedule, enabled: true, timeZone: "UTC" };
  const delaySeconds = 172_800;
  const saved = h.residents.writeProfileOverrides(profile.id, profile.revision, { schedule, loop: { delaySeconds } });
  assert.ok(saved.ok && saved.changed);
  assert.equal(run().settings.loop.delaySeconds, profile.settings.loop.delaySeconds);
  assert.equal(run().nextWakeAt, clock + profile.settings.loop.delaySeconds * 1000);

  const announcements: number[] = [];
  h.registry.subscribe(event => {
    if (event.type === "resident_profile_upsert" && event.profile.id === profile.id) announcements.push(event.profile.revision);
  });
  setPreview(true);
  const applied = h.residents.updateLoopSchedule(profile.id, saved.profile.revision, { schedule, delaySeconds });
  assert.ok(applied.ok);
  assert.equal(applied.profile.revision, saved.profile.revision);
  assert.deepEqual(run().settings.schedule, schedule);
  assert.equal(run().settings.loop.delaySeconds, delaySeconds);
  assert.equal(run().nextWakeAt, clock + delaySeconds * 1000);
  assert.deepEqual(announcements, [saved.profile.revision]);
  assert.ok(h.residents.updateLoopSchedule(profile.id, saved.profile.revision, { schedule, delaySeconds }).ok);
  assert.deepEqual(announcements, [saved.profile.revision], "a run already using the schedule needs no rearm");
});

test("turning the flag off stops relaunching and completes the live run", async () => {
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const run = liveRuns()[0]!;
  setFlag(false);
  await s.flagChanged();
  assert.equal(liveRuns().length, 0);
  assert.equal(runs().find((candidate) => candidate.id === run.id)!.ended, true);
  assert.equal(s.completed.length, 1);
  assert.equal(s.pending().length, 0, "no relaunch is scheduled while the flag is off");
  // Back on, it starts again.
  setFlag(true);
  await s.flagChanged();
  assert.equal(liveRuns().length, 1);
});

for (const digestHash of [LAUNCH_INPUTS_HASH, "a-newer-digest"]) {
  const boot = digestHash === LAUNCH_INPUTS_HASH ? "unchanged startup" : "upgrade";
  test(`${boot} waits for late SDK registration and closes only the original session once`, async () => {
    const h = harness();
    const s = supervise(h, { digestHash });
    await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "copilot:start:late" }, { systemLaunch: true });
    const run = liveRuns()[0]!;
    const task = h.registry.getTask(store.getResidentRun(run.id)!.run.taskId)!;
    writeSystemResidentSupervision(COPILOT_PROFILE_ID, { runId: run.id, runDigestHash: LAUNCH_INPUTS_HASH }, clock);
    s.supervisor.start();
    await settle();
    assert.deepEqual(runs(), [run]);
    assert.deepEqual(s.completed, []);
    const other = h.registry.registerSdkSession({
      id: "sdk:other", taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
      agentSessionId: "other", initialState: "idle",
    });
    h.registry.upsertTask({ ...task, sessionId: other.id });
    await s.flagChanged();
    assert.deepEqual(runs(), [run]);
    h.registry.upsertTask(task);
    const original = h.registry.registerSdkSession({
      id: task.sessionId!, taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
      agentSessionId: "late", initialState: "starting",
    });
    await settle();
    assert.deepEqual(runs(), [run]);
    h.registry.applyDriverEvent(original.id, { kind: "turn_done", usage: null });
    await settle();
    assert.deepEqual(s.closures, [original.id]);
    assert.equal(recordedClosure(task.id), original.id);
    assert.equal(h.registry.getSession(other.id)?.state, "idle");
    assert.equal(s.completed.length, 1);
    assert.equal(runs().length, 2);
    assert.equal(liveRuns().length, 1);
    assert.notEqual(liveRuns()[0]!.id, run.id);
  });
}

test("a live run launched with other inputs (digest, version or Persona) is restarted", async () => {
  const h = harness();
  const s = supervise(h, { digestHash: "a-newer-digest" });
  // A run the previous build launched, recorded with this build's digest under another hash.
  const old = await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "copilot:start:old-build" }, { systemLaunch: true });
  assert.equal(old.ok, true);
  registerIdleCopilot(h, liveRuns()[0]!.id);
  writeSystemResidentSupervision(COPILOT_PROFILE_ID, { runId: liveRuns()[0]!.id, runDigestHash: LAUNCH_INPUTS_HASH }, clock);
  s.supervisor.start();
  await settle();
  assert.equal(liveRuns().length, 1);
  assert.match(liveRuns()[0]!.request, /^copilot:restart:/);
  assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.runDigestHash, "a-newer-digest");
});

async function restoredTurn(digestHash: string, runtimeStopped?: CopilotSupervisorDeps["runtimeStopped"]) {
  const h = harness();
  const s = supervise(h, { digestHash, runtimeStopped });
  await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: "copilot:start:previous" }, { systemLaunch: true });
  const run = liveRuns()[0]!;
  const task = h.registry.getTask(store.getResidentRun(run.id)!.run.taskId)!;
  const session = h.registry.registerSdkSession({
    id: task.sessionId!, taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
    agentSessionId: `restored-${digestHash}`, initialState: "idle",
  });
  writeSystemResidentSupervision(COPILOT_PROFILE_ID, { runId: run.id, runDigestHash: "previous" }, clock);
  h.registry.applyDriverEvent(session.id, { kind: "state", state: "working", activity: null });
  s.supervisor.start();
  await settle();
  assert.equal(s.supervisor.status().waitingForIdle, "restart");
  return { h, s, run, task, session };
}

test("an upgrade waiting for idle cannot follow the restored task to a rebound SDK session", async () => {
  const { h, s, run, task, session } = await restoredTurn("upgraded");
  const rebound = h.registry.registerSdkSession({
    id: "sdk:rebound", taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
    agentSessionId: "new-conversation", initialState: "idle",
  });
  h.registry.upsertTask({ ...task, sessionId: rebound.id });
  h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
  await s.flagChanged();
  assert.deepEqual(s.closures, []);
  assert.deepEqual(s.completed, []);
  assert.deepEqual(runs(), [run]);
  assert.equal(h.registry.getTask(task.id)?.sessionId, rebound.id);
  assert.equal(h.registry.getSession(rebound.id)?.state, "idle");
});

async function idleCopilot() {
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const run = liveRuns()[0]!;
  return { h, s, run, ...registerIdleCopilot(h, run.id) };
}

function registerIdleCopilot(h: ReturnType<typeof harness>, runId: string) {
  const task = h.registry.getTask(store.getResidentRun(runId)!.run.taskId)!;
  const session = h.registry.registerSdkSession({
    id: task.sessionId!, taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
    agentSessionId: `before-restart-${runId}`, initialState: "idle",
  });
  return { task, session };
}

function recordedClosure(taskId: string): string | undefined {
  const episode = openDb().prepare("SELECT session_id FROM managed_episodes WHERE task_id = ? AND state IN ('ending', 'ended')").get(taskId);
  return episode ? String(episode.session_id) : getTaskSessionClosure(taskId)?.sessionId;
}

async function refuseCompletionWrite(attempt: () => Promise<void>) {
  const db = openDb();
  db.exec(`CREATE TEMP TRIGGER refuse_closure BEFORE INSERT ON tasks WHEN NEW.status = 'done'
    BEGIN SELECT RAISE(ABORT, 'closure write refused'); END`);
  try {
    await attempt();
  } finally {
    db.exec("DROP TRIGGER refuse_closure");
  }
}

test("turning Copilot off retries a failed task write without launching a successor", async () => {
  const { h, s, run, task } = await idleCopilot();
  setFlag(false);
  await refuseCompletionWrite(s.flagChanged);
  assert.deepEqual(runs(), [run]);
  assert.equal(h.registry.getTask(task.id)?.status, "running");
  assert.deepEqual(s.completed, []);
  assert.equal(await s.fire(), COPILOT_RELAUNCH_DELAY_MS);
  assert.deepEqual(s.completed, [`${task.id}:Copilot was turned off.`]);
  assert.equal(h.registry.getTask(task.id)?.status, "done");
  assert.deepEqual(runs(), [{ ...run, ended: true, slot: null }]);
  assert.deepEqual(s.closures, []);
  assert.equal(s.pending().length, 0);
});

test("a flag-off listener failure after commit releases the slot and preserves the idle session on re-enable", async () => {
  const { h, s, run, task, session } = await idleCopilot();
  let notifications = 0;
  const listener = (event: import("../src/shared/types.ts").ServerEvent) => {
    if (event.type === "task_upsert" && event.task.id === task.id && event.task.status === "done") {
      notifications++;
      throw new Error("flag-off publication refused before ResidentManager");
    }
  };
  h.registry.prependListener("event", listener);
  setFlag(false);
  await s.flagChanged();
  h.registry.off("event", listener);
  assert.equal(notifications, 1);
  const committed = getDurableTask(task.id);
  assert.equal(committed?.status, "done");
  assert.equal(committed.outcome, "Copilot was turned off.");
  assert.deepEqual(runs(), [{ ...run, ended: true, slot: null }]);
  setFlag(true);
  await s.flagChanged();
  assert.equal(liveRuns().length, 1);
  assert.notEqual(liveRuns()[0]!.id, run.id);
  assert.equal(s.pending().length, 0);
  assert.equal(recordedClosure(task.id), undefined);
  assert.deepEqual(s.closures, []);
  assert.equal(h.registry.getSession(session.id)?.state, "idle");
});

test("an upgrade retries a failed runtime departure check without repeating the predecessor closure", async () => {
  const probes: string[] = [];
  const { h, s, run, task, session } = await restoredTurn("upgraded", async id => {
    probes.push(id);
    if (probes.length === 1) throw new Error("runtime inspection unavailable");
    return true;
  });
  h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
  await settle();
  assert.deepEqual(probes, [session.id]);
  assert.equal(recordedClosure(task.id), session.id);
  assert.deepEqual(liveRuns(), []);
  assert.equal(s.pending().length, 1);
  assert.equal(await s.fire(), COPILOT_RELAUNCH_DELAY_MS);
  assert.deepEqual(probes, [session.id, session.id]);
  assert.deepEqual(s.closures, [session.id]);
  assert.equal(s.completed.length, 1);
  assert.equal(liveRuns().length, 1);
  assert.notEqual(liveRuns()[0]!.id, run.id);
  assert.equal(s.pending().length, 0);
});

test("an SDK turn reserved before the working event prevents manual restart", async () => {
  const { s, run, session } = await idleCopilot();
  s.reserved.add(session.id);
  assert.deepEqual(await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart"), {
    ok: false, error: "Wait for Copilot to finish its current turn before restarting.",
  });
  assert.deepEqual(runs(), [run]);
  assert.deepEqual(s.closures, []);
  s.reserved.clear();
  assert.deepEqual(await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart"), { ok: true });
  assert.deepEqual(s.closures, [session.id]);
});

test("a reservation during pause defers replacement and a rejected send needs no registry event to resume it", async t => {
  const { h, s, run, task, session } = await restoredTurn("upgraded");
  t.mock.method(s.loop, "pause", () => { s.reserved.add(session.id); }, { times: 1 });
  h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
  await settle();
  assert.deepEqual(runs(), [run]);
  assert.equal(recordedClosure(task.id), undefined);
  assert.equal(s.supervisor.status().waitingForIdle, "restart");
  s.reserved.clear();
  await s.fire();
  assert.deepEqual(s.closures, [session.id]);
  assert.equal(liveRuns().length, 1);
  assert.notEqual(liveRuns()[0]!.id, run.id);
});

function rebindOnRemoval(registry: Registry, runId: string, task: import("../src/shared/types.ts").Task) {
  const recorded: (string | undefined)[] = [];
  const unsubscribe = registry.subscribe(event => {
    if (event.type !== "resident_run_remove" || event.id !== runId) return;
    recorded.push(recordedClosure(task.id));
    registry.registerSdkSession({
      id: "sdk:late-rebind", taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
      agentSessionId: "late-rebind", initialState: "idle",
    });
    registry.upsertTask({ ...task, sessionId: "sdk:late-rebind" });
  });
  return { recorded, unsubscribe };
}

for (const [managed, scenario] of [
  [false, "unchanged"], [true, "unchanged"],
  [false, "rebound"], [true, "rebound"],
  [false, "rebound before upgrade"], [true, "rebound before upgrade"],
] as const) {
  test(`a fresh supervisor waits for committed ${managed ? "managed" : "legacy"} Copilot shutdown without repeating closure (task ${scenario})`, async t => {
    const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
    overrideFeatureFlag(t, "managed-session-completion", managed);
    const { h, s, run, task, session } = await restoredTurn("upgraded");
    const rebind = scenario === "unchanged" ? null : rebindOnRemoval(h.registry, run.id, task);
    // Interrupt the daemon after the transaction and slot release, before the sweep settles.
    t.mock.method(h.tasks, "sweepMissionSessionClosures", async () => {});
    s.stopping.add(session.id);
    h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
    await settle();
    assert.deepEqual(s.closures, [session.id]);
    assert.equal(recordedClosure(task.id), session.id);
    assert.equal(!!getTaskSessionClosure(task.id), !managed);
    assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.closingSessionId, session.id);
    assert.deepEqual(liveRuns(), []);
    if (rebind) {
      rebind.unsubscribe();
      assert.deepEqual(rebind.recorded, [session.id]);
      assert.equal(getDurableTask(task.id)?.sessionId, "sdk:late-rebind");
      assert.equal(getDurableTask(task.id)?.status, "running");
    }
    await s.supervisor.stop();
    await h.residents.stop();
    if (scenario === "rebound before upgrade") {
      // Before schema 159, only the run and closure record survive a rebind.
      writeSystemResidentSupervision(COPILOT_PROFILE_ID, { closingSessionId: null }, clock);
    }

    const probes: string[] = [];
    let departed = false;
    const fresh = harness();
    const next = supervise(fresh, { runtimeStopped: async id => {
      probes.push(id);
      return departed;
    } });
    next.supervisor.start();
    await settle();
    assert.deepEqual(liveRuns(), [], "a free slot does not prove the previous runtime stopped");
    assert.deepEqual(probes, [session.id]);
    assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.closingSessionId, session.id);
    departed = true;
    assert.equal(await next.fire(), COPILOT_RELAUNCH_DELAY_MS);
    assert.deepEqual(probes, [session.id, session.id]);
    assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.closingSessionId, null);
    assert.equal(liveRuns().length, 1);
    assert.equal(runs().length, 2);
    assert.deepEqual(next.completed, []);
    assert.deepEqual(next.closures, []);
    assert.equal(next.pending().length, 0);
    if (rebind) {
      assert.equal(getDurableTask(task.id)?.sessionId, "sdk:late-rebind");
      assert.equal(getDurableTask(task.id)?.status, "running");
      assert.equal(h.registry.getSession("sdk:late-rebind")?.state, "idle");
    }

    // A later boot must not search past a newer run to an old, unswept record.
    await next.supervisor.stop();
    fresh.residents.endRun(liveRuns()[0]!.id);
    assert.equal(recordedClosure(task.id), session.id);
    const probe = t.mock.fn(async () => false);
    const later = supervise(fresh, { runtimeStopped: probe });
    later.supervisor.start();
    await settle();
    assert.equal(probe.mock.callCount(), 0);
    assert.equal(liveRuns().length, 1);
  });
}

async function sweptCopilotRebind(t: import("node:test").TestContext, unavailable?: CopilotSupervisorDeps["unavailable"]) {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
  const { sdkRuntimeClosed } = await import("../src/server/sdk/store.ts");
  overrideFeatureFlag(t, "managed-session-completion", false);
  const { h, s, run, task, session } = await restoredTurn("upgraded");
  const rebind = rebindOnRemoval(h.registry, run.id, task);
  s.stopping.add(session.id);
  h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
  clock = Date.now();
  await settle();
  rebind.unsubscribe();
  assert.deepEqual(rebind.recorded, [session.id]);
  assert.deepEqual(s.closures, [session.id]);
  h.registry.applyDiscovery([]);
  await h.tasks.sweepMissionSessionClosures();
  assert.equal(getTaskSessionClosure(task.id), null);
  assert.deepEqual(liveRuns(), []);
  await s.supervisor.stop();
  await h.residents.stop();

  const fresh = harness();
  const sdk = new SdkSupervisor(fresh.registry, MISSION_TEST_MCP_DEPS);
  const stops: string[] = [];
  const rebound = getDurableTask(task.id)!;
  assert.equal(rebound.sessionId, "sdk:late-rebind");
  fresh.registry.upsertTask(rebound);
  for (const id of [session.id, rebound.sessionId]) {
    const closed = deferred();
    sdk.adopt({
      registration: { id, name: task.title, agent: task.agent, cwd: "/copilot", initialState: "idle" },
      durable: { taskId: task.id, agentSessionId: id === session.id ? session.agentSessionId : "late-rebind",
        model: task.model, effort: task.effort, turnInProgress: false },
      handle: {
        events: (async function* () {
          await closed.promise;
          yield { kind: "exited" as const, reason: "stopped", resumable: true };
        })(),
        runtimeClosed: closed.promise,
        stop: async () => { stops.push(id); closed.resolve(); },
        send: async () => "started", sendIfIdle: async () => "started", interrupt: async () => {}, answer: async () => {},
        setPermissionMode: null, setEffort: null, setModel: null, clearContext: null,
      },
    });
    t.after(() => closed.resolve());
  }
  const next = supervise(fresh, {
    unavailable,
    requestStop: id => sdk.requestStop(id),
    runtimeStopped: async id => !sdk.handleFor(id) && sdkRuntimeClosed(id),
  });
  return { next, fresh, session, sdk, stops, rebound, task, sdkRuntimeClosed };
}

test("after the real legacy sweep drops a rebound closure, Copilot stops only the original SDK runtime", async t => {
  const { next, fresh, session, sdk, stops, rebound, task, sdkRuntimeClosed } = await sweptCopilotRebind(t);
  next.reserved.add(session.id);
  next.supervisor.start();
  await settle();
  assert.deepEqual(stops, [], "an outstanding turn protects the original driver");
  assert.deepEqual(liveRuns(), []);
  next.reserved.clear();
  await next.fire();
  assert.deepEqual(stops, [session.id]);
  assert.equal(sdk.handleFor(session.id), null);
  assert.equal(sdkRuntimeClosed(session.id), true);
  assert.deepEqual(liveRuns(), [], "the request still needs positive departure confirmation");
  await next.fire();
  assert.deepEqual(stops, [session.id]);
  assert.equal(liveRuns().length, 1);
  assert.equal(runs().length, 2);
  assert.deepEqual(next.closures, []);
  assert.equal(next.pending().length, 0);
  assert.ok(sdk.handleFor(rebound.sessionId!));
  assert.equal(fresh.registry.getSession(rebound.sessionId!)?.state, "idle");
  assert.equal(getDurableTask(task.id)?.sessionId, rebound.sessionId);
  assert.equal(getDurableTask(task.id)?.status, "running");
});

for (const timing of ["before startup", "during shutdown retry"] as const) {
  test(`after the real legacy sweep, a new task owner ${timing} releases Copilot without stopping either driver`, async t => {
    const { mkTask } = await import("./helpers/session-fixture.ts");
    const { next, fresh, session, sdk, stops, rebound, task } = await sweptCopilotRebind(t);
    const original = sdk.handleFor(session.id);
    assert.ok(original);
    if (timing === "during shutdown retry") {
      next.reserved.add(session.id);
      next.supervisor.start();
      await settle();
      assert.deepEqual(liveRuns(), [], "a busy predecessor alone still blocks launch");
    }

    const owner = mkTask({ id: "new-owner", status: "running", sessionId: session.id });
    fresh.registry.upsertTask(owner);
    const before = getDurableTask(owner.id);
    assert.equal(before?.sessionId, session.id);
    if (timing === "before startup") {
      next.supervisor.start();
      await settle();
    } else {
      await next.fire();
    }
    assert.equal(liveRuns().length, 1);
    assert.equal(runs().length, 2);
    assert.equal(next.pending().length, 0);
    assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.closingSessionId, null);
    assert.deepEqual(next.closures, []);
    assert.deepEqual(stops, []);
    assert.equal(sdk.handleFor(session.id), original);
    assert.deepEqual(getDurableTask(owner.id), before);
    assert.ok(sdk.handleFor(rebound.sessionId!));
    assert.equal(getDurableTask(task.id)?.sessionId, rebound.sessionId);
  });
}

test("after the real legacy sweep, a temporary new owner during the readiness check cannot bypass departure", async t => {
  const { mkTask } = await import("./helpers/session-fixture.ts");
  const probe = deferred();
  const check = t.mock.fn(async () => { await probe.promise; return null; });
  const { next, fresh, session, sdk, stops, rebound } = await sweptCopilotRebind(t, check);
  fresh.registry.upsertTask(mkTask({ id: "temporary", status: "running", sessionId: session.id }));
  next.supervisor.start();
  await settle();
  assert.equal(check.mock.callCount(), 1);
  fresh.registry.upsertTask({ ...rebound, sessionId: session.id });
  probe.resolve();
  await settle();
  assert.deepEqual(liveRuns(), []);
  assert.equal(next.pending().length, 1);
  assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.closingSessionId, session.id);
  assert.ok(sdk.handleFor(session.id));
  assert.deepEqual(stops, []);
});

for (const protection of ["the original task reclaiming its session", "later completed work"] as const) {
  test(`after the real legacy sweep, ${protection} protects the previous SDK runtime`, async t => {
    const { next, fresh, session, sdk, stops, rebound } = await sweptCopilotRebind(t);
    if (protection === "the original task reclaiming its session") {
      fresh.registry.upsertTask({ ...rebound, sessionId: session.id });
    } else {
      const { markWorkCycleActive, completeWorkCycle } = await import("../src/server/db.ts");
      markWorkCycleActive(session.agentSessionId!, clock + 1);
      completeWorkCycle(session.agentSessionId!, clock + 2, clock + 2);
    }
    next.supervisor.start();
    await settle();
    await next.fire();
    assert.deepEqual(stops, []);
    assert.ok(sdk.handleFor(session.id));
    assert.deepEqual(next.closures, []);
    assert.deepEqual(liveRuns(), []);
  });
}

for (const managed of [false, true]) {
  test(`a throwing task listener cannot bypass ${managed ? "managed" : "legacy"} Copilot shutdown after commit`, async t => {
    const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
    overrideFeatureFlag(t, "managed-session-completion", managed);
    const { h, s, task, session } = await idleCopilot();
    s.stopping.add(session.id);
    const sweep = t.mock.method(h.tasks, "sweepMissionSessionClosures", async () => {});
    const listener = (event: import("../src/shared/types.ts").ServerEvent) => {
      if (event.type === "task_upsert" && event.task.id === task.id && event.task.status === "done") {
        throw new Error("task publication refused");
      }
    };
    // Exercise both sides of ResidentManager's synchronous slot release.
    if (managed) h.registry.prependListener("event", listener);
    else h.registry.subscribe(listener);
    const result = await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart");
    h.registry.off("event", listener);
    assert.equal(result.ok, false);
    assert.equal(recordedClosure(task.id), session.id);
    assert.equal(!!getTaskSessionClosure(task.id), !managed);
    assert.deepEqual(liveRuns(), []);
    await t.waitFor(() => assert.equal(sweep.mock.callCount(), 1));
    await s.fire();
    assert.deepEqual(liveRuns(), [], "the retry must still verify departure");
    s.stopping.clear();
    await s.fire();
    assert.equal(liveRuns().length, 1);
    assert.equal(sweep.mock.callCount(), 1);
    assert.equal(s.pending().length, 0);
  });
}

for (const path of ["upgrade", "manual restart"] as const) {
  test(`${path} waits for the previous SDK runtime to stop before launching a successor`, async () => {
    const { h, s, task, session } = path === "upgrade" ? await restoredTurn("upgraded") : await idleCopilot();
    s.stopping.add(session.id);
    if (path === "upgrade") h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
    else assert.equal((await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart")).ok, false);
    await settle();
    assert.equal(recordedClosure(task.id), session.id);
    assert.deepEqual(liveRuns(), []);
    await s.fire();
    assert.deepEqual(liveRuns(), []);
    s.stopping.clear();
    await s.fire();
    assert.equal(liveRuns().length, 1);
    assert.deepEqual(s.closures, [session.id]);
    assert.equal(s.pending().length, 0);
  });

  test(`${path} records the original session closure before a run-removal listener rebinds the task`, async () => {
    const { h, s, run, task, session } = path === "upgrade" ? await restoredTurn("upgraded") : await idleCopilot();
    const { recorded, unsubscribe } = rebindOnRemoval(h.registry, run.id, task);
    if (path === "upgrade") h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
    else assert.deepEqual(await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart"), { ok: true });
    await settle();
    unsubscribe();
    assert.deepEqual(recorded, [session.id]);
    assert.equal(recordedClosure(task.id), session.id);
    assert.equal(h.registry.getTask(task.id)?.sessionId, "sdk:late-rebind");
    assert.equal(h.registry.getTask(task.id)?.status, "running");
    assert.equal(h.registry.getSession("sdk:late-rebind")?.state, "idle");
    assert.deepEqual(s.closures, [session.id]);
    assert.equal(s.completed.length, 1);
    assert.equal(runs().length, 2);
    assert.equal(runs()[0]!.ended, true);
    assert.equal(liveRuns().length, 1);
    assert.notEqual(liveRuns()[0]!.id, run.id);
    assert.equal(s.pending().length, 0);
  });

  test(`${path} keeps the predecessor live until durable closure succeeds on retry`, async () => {
    const { h, s, run, task, session } = path === "upgrade" ? await restoredTurn("upgraded") : await idleCopilot();
    await refuseCompletionWrite(async () => {
      if (path === "upgrade") h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
      else assert.equal((await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart")).ok, false);
      await settle();
      assert.deepEqual(runs(), [run]);
      assert.equal(h.registry.getTask(task.id)?.status, "running");
      assert.equal(h.registry.getSession(session.id)?.state, "idle");
      assert.equal(recordedClosure(task.id), undefined);
      assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.closingSessionId, null);
      assert.deepEqual(s.closures, []);
      assert.deepEqual(s.completed, []);
      assert.equal(s.pending().length, 1);
    });
    await s.fire();
    assert.deepEqual(s.closures, [session.id]);
    assert.equal(recordedClosure(task.id), session.id);
    assert.equal(s.completed.length, 1);
    assert.equal(runs().length, 2);
    assert.equal(runs()[0]!.ended, true);
    assert.equal(liveRuns().length, 1);
    assert.notEqual(liveRuns()[0]!.id, run.id);
    assert.equal(s.pending().length, 0);
  });
}

for (const change of ["rebind", "active turn"] as const) {
  test(`startup keeps the original replacement pending after a synchronous ${change} during pause`, async t => {
    const { h, s, run, task, session } = await restoredTurn(change === "rebind" ? "upgraded" : "previous");
    const rebound = "sdk:pause-rebind";
    const pause = t.mock.method(s.loop, "pause", () => {
      if (change === "rebind") {
        h.registry.registerSdkSession({
          id: rebound, taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
          agentSessionId: "pause-rebind", initialState: "idle",
        });
        h.registry.upsertTask({ ...task, sessionId: rebound });
      } else {
        h.registry.applyDriverEvent(session.id, { kind: "state", state: "working", activity: null });
      }
    }, { times: 1 });
    h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
    await settle();
    assert.equal(pause.mock.callCount(), 1);
    assert.deepEqual(runs(), [run]);
    assert.equal(recordedClosure(task.id), undefined);
    assert.deepEqual(s.completed, []);
    assert.equal(s.supervisor.status().waitingForIdle, "restart");
    if (change === "rebind") h.registry.upsertTask(task);
    else h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
    await settle();
    assert.deepEqual(s.closures, [session.id]);
    assert.equal(recordedClosure(task.id), session.id);
    if (change === "rebind") assert.equal(h.registry.getSession(rebound)?.state, "idle");
    assert.equal(s.completed.length, 1);
    assert.equal(runs().length, 2);
    assert.equal(liveRuns().length, 1);
    assert.notEqual(liveRuns()[0]!.id, run.id);
    assert.equal(s.pending().length, 0);
  });
}

test("a failed Reset state preserves the startup retry for the original session", async t => {
  const { h, s, run, task, session } = await restoredTurn("previous");
  const errors = t.mock.method(console, "error", () => {});
  await refuseCompletionWrite(async () => {
    h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
    await settle();
    assert.equal(s.pending().length, 1);
    const reset = await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "reset", { resetState: true });
    assert.equal(reset.ok, false);
    assert.equal(errors.mock.calls.filter(call => String(call.arguments[1]).includes("closure write refused")).length, 2);
    assert.deepEqual(runs(), [run]);
    assert.equal(recordedClosure(task.id), undefined);
    assert.deepEqual(s.completed, []);
  });
  assert.equal(await s.fire(), COPILOT_RELAUNCH_DELAY_MS);
  assert.deepEqual(s.closures, [session.id]);
  assert.equal(recordedClosure(task.id), session.id);
  assert.deepEqual(s.completed, [`${task.id}:Restarted with Mission Control.`]);
  assert.equal(runs().length, 2);
  assert.equal(liveRuns().length, 1);
  assert.match(liveRuns()[0]!.request, /^copilot:restart:/);
  assert.equal(s.pending().length, 0);
});

test("a refused completion cannot redirect its retry after a rebind", async t => {
  const { h, s, run, task } = await idleCopilot();
  const refusal = t.mock.method(h.tasks, "completeReplacedResident", async () => null);
  assert.equal((await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart")).ok, false);
  refusal.mock.restore();
  const rebound = h.registry.registerSdkSession({
    id: "sdk:retry-rebind", taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
    agentSessionId: "retry-rebind", initialState: "idle",
  });
  h.registry.upsertTask({ ...task, sessionId: rebound.id });
  assert.equal((await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart")).ok, false);
  await s.fire();
  assert.deepEqual(runs(), [run]);
  assert.equal(h.registry.getTask(task.id)?.sessionId, rebound.id);
  assert.equal(h.registry.getSession(rebound.id)?.state, "idle");
  assert.equal(recordedClosure(task.id), undefined);
  assert.deepEqual(s.closures, []);
  assert.deepEqual(s.completed, []);
});

test("a refused manual restart during a temporary rebind preserves the pending startup replacement", async () => {
  const { h, s, run, task, session } = await restoredTurn("previous");
  const rebound = h.registry.registerSdkSession({
    id: "sdk:temporary", taskId: task.id, name: task.title, agent: task.agent, cwd: "/copilot",
    agentSessionId: "temporary", initialState: "idle",
  });
  h.registry.upsertTask({ ...task, sessionId: rebound.id });
  assert.equal((await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart")).ok, false);
  assert.equal(s.supervisor.status().waitingForIdle, "restart");
  h.registry.upsertTask(task);
  await settle();
  assert.deepEqual(runs(), [run]);
  assert.deepEqual(s.closures, []);
  h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
  await settle();
  assert.deepEqual(s.closures, [session.id]);
  assert.equal(recordedClosure(task.id), session.id);
  assert.equal(h.registry.getSession(rebound.id)?.state, "idle");
  assert.equal(runs().length, 2);
  assert.equal(liveRuns().length, 1);
  assert.notEqual(liveRuns()[0]!.id, run.id);
  assert.equal(s.pending().length, 0);
});

test("a busy manual restart cannot cancel a pending startup replacement", async () => {
  const { h, s, run, session } = await restoredTurn("previous");
  assert.equal((await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "restart")).ok, false);
  assert.deepEqual(runs(), [run]);
  assert.equal(s.supervisor.status().waitingForIdle, "restart");
  h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
  await settle();
  assert.deepEqual(s.closures, [session.id]);
  assert.equal(liveRuns().length, 1);
  assert.notEqual(liveRuns()[0]!.id, run.id);
});

for (const [boot, digestHash, reenable] of [
  ["unchanged restart", "previous", null],
  ["unchanged restart with Copilot toggled off and on", "previous", "before"],
  ["unchanged restart with Copilot disabled through turn_done", "previous", "after"],
  ["upgrade with Copilot disabled through turn_done", "upgraded", "after"],
  ["upgrade", "upgraded", null],
] as const) {
  test(`${boot} waits for the restored Copilot turn, then closes only that session`, async () => {
    const { h, s, run, session } = await restoredTurn(digestHash);
    if (reenable) {
      setFlag(false);
      await s.flagChanged();
      assert.equal(s.supervisor.status().waitingForIdle, "complete");
      if (reenable === "before") {
        setFlag(true);
        await s.flagChanged();
      }
      assert.equal(liveRuns()[0]!.id, run.id);
    }
    assert.deepEqual(s.completed, []);
    assert.deepEqual(s.closures, []);
    h.registry.applyDriverEvent(session.id, { kind: "state", state: "idle", activity: null });
    await settle();
    assert.deepEqual(s.closures, [], "an idle hint does not settle an active work cycle");
    h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
    await settle();
    assert.deepEqual(s.closures, [session.id]);
    assert.equal(s.completed.length, 1);
    if (reenable === "after") {
      assert.equal(liveRuns().length, 0);
      assert.equal(runs().length, 1);
      assert.equal(s.pending().length, 0);
      setFlag(true);
      await s.flagChanged();
    }
    assert.equal(liveRuns().length, 1);
    assert.notEqual(liveRuns()[0]!.id, run.id);
    await s.flagChanged();
    assert.equal(runs().length, 2, "ordinary flag reconciliation does not repeat startup");
    assert.equal(s.supervisor.status().waitingForIdle, null);
    assert.equal(s.completed.length, 1);
    assert.deepEqual(s.closures, [session.id]);
  });
}

test("startup recovery with no leftover Copilot session issues no closure and makes no writes", async () => {
  const { reconcileReplacedCopilotSessions } = await import("../src/server/copilot/recovery.ts");
  const { registry } = harness();
  const db = openDb();
  assert.deepEqual(runs(), []);
  const changes = db.prepare("SELECT total_changes() AS n");
  const before = changes.get();
  assert.equal(reconcileReplacedCopilotSessions(registry), 0);
  assert.deepEqual(changes.get(), before, "no closure, episode or session writes");
});

async function endedCopilot(episodeId: string) {
  const { reconcileReplacedCopilotSessions } = await import("../src/server/copilot/recovery.ts");
  const { RESIDENT_RESTART_PAUSE_REASON } = await import("../src/shared/residents.ts");
  const db = openDb();
  const h = harness();
  const repair = () => reconcileReplacedCopilotSessions(h.registry);
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const run = liveRuns()[0]!;
  const taskId = store.getResidentRun(run.id)!.run.taskId;
  const sessionId = h.registry.getTask(taskId)!.sessionId!;
  await s.supervisor.stop();
  h.residents.endRun(run.id);
  db.prepare("UPDATE resident_runs SET pause_reason = ? WHERE id = ?").run(RESIDENT_RESTART_PAUSE_REASON, run.id);
  db.prepare("UPDATE tasks SET status = 'done', completed_at = 10, outcome = ? WHERE id = ?")
    .run("Restarted on Copilot's new settings or knowledge.", taskId);
  db.prepare("UPDATE sdk_sessions SET status = 'suspended', agent_session_id = 'old-conversation' WHERE id = ?").run(sessionId);
  db.prepare(`INSERT INTO session_work_episodes (session_id, episode_id, agent_session_id, started_at, updated_at)
    VALUES (?, ?, 'old-conversation', 1, 1)`).run(sessionId, episodeId);
  db.prepare(`INSERT INTO task_work_episode_bindings (task_id, session_id, episode_id, agent_session_id, bound_at, updated_at)
    VALUES (?, ?, ?, 'old-conversation', 1, 1)`).run(taskId, sessionId, episodeId);
  return { db, h, run, taskId, sessionId, repair };
}

test("startup repairs only the idle, still-bound legacy Copilot session once", async () => {
  const { db, h, run, taskId, sessionId, repair } = await endedCopilot("previous");
  const untouched = () => {
    repair();
    assert.equal(getTaskSessionClosure(taskId), null);
  };
  untouched(); // Interrupted turn.
  db.prepare("UPDATE sdk_sessions SET turn_in_progress = 0 WHERE id = ?").run(sessionId);
  function guarded(sql: string, ...params: string[]): void {
    db.exec("SAVEPOINT guard");
    try {
      db.prepare(sql).run(...params);
      untouched();
    } finally {
      db.exec("ROLLBACK TO guard; RELEASE guard");
    }
  }
  guarded("UPDATE resident_runs SET profile_id = 'builtin:sidekick' WHERE id = ?", run.id);
  guarded("UPDATE tasks SET outcome = 'Copilot was turned off.' WHERE id = ?", taskId);
  guarded("UPDATE session_work_episodes SET prompted_at = 11 WHERE episode_id = 'previous'");
  guarded("UPDATE tasks SET session_id = 'reassigned' WHERE id = ?", taskId);
  guarded(`INSERT INTO pending_turns (id, note_key, seq, text, state, created_at, updated_at)
    VALUES ('later', 'old-conversation', 1, 'hello', 'queued', 2, 2)`);
  h.registry.setSessionPause(sessionId, { reason: "operator", phase: "frozen", since: 1, stopped: true, interrupted: null });
  untouched();
  h.registry.setSessionPause(sessionId, null);
  repair();
  assert.equal(getTaskSessionClosure(taskId)?.sessionId, sessionId);
  const changes = db.prepare("SELECT total_changes() AS n");
  const before = changes.get();
  repair();
  assert.deepEqual(changes.get(), before);
});

async function deliveredCopilot(episodeId: string) {
  const { db, h, taskId, sessionId, repair } = await endedCopilot(episodeId);
  db.prepare("UPDATE sdk_sessions SET turn_in_progress = 0 WHERE id = ?").run(sessionId);
  db.prepare(`INSERT INTO managed_episodes
    (id, session_id, task_id, source, name, grants, attachments, provenance, state, delivery_at, delivery_outcome)
    VALUES (?, ?, ?, ?, 'Copilot', '[]', '[]', 'task', 'live', 10, 'Restarted')`)
    .run(episodeId, sessionId, taskId, JSON.stringify({
      id: sessionId, agent: "claude", agentSessionId: "old-conversation", cwd: "/copilot", runtime: "sdk",
    }));
  const episode = () => db.prepare("SELECT * FROM managed_episodes WHERE id = ?").get(episodeId)!;
  const sdk = () => db.prepare("SELECT * FROM sdk_sessions WHERE id = ?").get(sessionId)!;
  return { db, registry: h.registry, taskId, sessionId, repair, episode, sdk };
}

const noDrivers = { handleFor: () => null, reopening: () => false };

for (const status of ["suspended", "running", "exited"] as const) {
  test(`a newer managed owner blocks Copilot recovery when the SDK status is ${status}`, async () => {
    const { reconcileCrashedCopilotSessions } = await import("../src/server/copilot/recovery.ts");
    const id = `old-owner-${status}`;
    const { db, registry, taskId, sessionId, repair, episode, sdk } = await deliveredCopilot(id);
    db.prepare("UPDATE sdk_sessions SET status = ?, runtime_closed_at = 11 WHERE id = ?").run(status, sessionId);
    if (status === "exited") db.prepare("UPDATE managed_episodes SET state = 'recoverable' WHERE id = ?").run(id);
    const recover = () => status === "suspended" ? repair() : reconcileCrashedCopilotSessions(registry, noDrivers);
    const before = { episode: episode(), sdk: sdk() };
    db.prepare(`INSERT INTO managed_episodes
      (id, session_id, task_id, source, name, grants, attachments, provenance, state)
      SELECT ?, session_id, task_id, source, name, grants, attachments, provenance, 'live'
      FROM managed_episodes WHERE id = ?`).run(`new-${id}`, id);
    assert.equal(await recover(), 0);
    assert.deepEqual(episode(), before.episode);
    assert.deepEqual(sdk(), before.sdk);
    assert.equal(getTaskSessionClosure(taskId), null);
    db.prepare("DELETE FROM managed_episodes WHERE id = ?").run(`new-${id}`);
    assert.equal(await recover(), 1);
    assert.equal(episode().state, "ending");
    assert.equal(await recover(), 0);
  });
}

test("a prior boot's recoverable Copilot episode requires verified departure, no resume claim and no later work", async () => {
  const { reconcileCrashedCopilotSessions } = await import("../src/server/copilot/recovery.ts");
  const { db, registry, taskId, sessionId, episode, sdk } = await deliveredCopilot("prior-boot");
  db.prepare("UPDATE sdk_sessions SET status = 'exited' WHERE id = ?").run(sessionId);
  db.prepare("UPDATE managed_episodes SET state = 'recoverable' WHERE session_id = ?").run(sessionId);
  const repair = () => reconcileCrashedCopilotSessions(registry, noDrivers);
  assert.equal(await repair(), 0);
  db.prepare("UPDATE sdk_sessions SET runtime_closed_at = 11 WHERE id = ?").run(sessionId);
  for (const guard of [
    "UPDATE managed_episodes SET receipt='claimed', claim_state='unsubmitted' WHERE session_id=?",
    "UPDATE managed_episodes SET claim_state='uncertain' WHERE session_id=?",
    "UPDATE session_work_episodes SET prompted_at=11 WHERE session_id=?",
    "UPDATE tasks SET outcome='Copilot was turned off.' WHERE session_id=?",
  ]) {
    db.exec("SAVEPOINT recovery");
    try {
      db.prepare(guard).run(sessionId);
      const before = { episode: episode(), sdk: sdk() };
      assert.equal(await repair(), 0, guard);
      assert.deepEqual(episode(), before.episode);
      assert.deepEqual(sdk(), before.sdk);
      assert.equal(getTaskSessionClosure(taskId), null);
    } finally {
      db.exec("ROLLBACK TO recovery; RELEASE recovery");
    }
  }
  assert.equal(await repair(), 1);
  assert.equal(episode().state, "ending");
  assert.equal(await repair(), 0);
});

test("a rejected departure probe preserves that session and still retires another verified Copilot", async () => {
  const { reconcileCrashedCopilotSessions } = await import("../src/server/copilot/recovery.ts");
  const first = await deliveredCopilot("probe-error");
  const second = await deliveredCopilot("probe-success");
  first.db.prepare("UPDATE sdk_sessions SET status = 'running', runtime_closed_at = 11 WHERE id IN (?, ?)")
    .run(first.sessionId, second.sessionId);
  const before = { episode: first.episode(), sdk: first.sdk() };
  const probed: string[] = [];
  const count = await reconcileCrashedCopilotSessions(first.registry, noDrivers, async ({ sessionId }) => {
    probed.push(sessionId);
    if (sessionId === first.sessionId) throw new Error("process snapshot unavailable");
    return true;
  });
  assert.deepEqual(probed.sort(), [first.sessionId, second.sessionId].sort());
  assert.equal(count, 1);
  assert.deepEqual(first.episode(), before.episode);
  assert.deepEqual(first.sdk(), before.sdk);
  assert.equal(getTaskSessionClosure(first.taskId), null);
  assert.equal(second.episode().state, "ending");
});

test("crash recovery requires proof of SDK departure and no current owner", async () => {
  const { reconcileCrashedCopilotSessions } = await import("../src/server/copilot/recovery.ts");
  const { mkSession } = await import("./helpers/session-fixture.ts");
  const { db, registry, taskId, sessionId, episode, sdk } = await deliveredCopilot("crashed");
  db.prepare("UPDATE sdk_sessions SET status = 'running' WHERE id = ?").run(sessionId);
  const before = episode();
  let reopening = false;
  const drivers = { handleFor: () => null, reopening: () => reopening };
  const repair = () => reconcileCrashedCopilotSessions(registry, drivers);
  const running = sdk();
  assert.equal(await repair(), 0, "a missing handle alone cannot prove departure");
  assert.deepEqual(sdk(), running);
  db.prepare("UPDATE sdk_sessions SET runtime_closed_at = 11 WHERE id = ?").run(sessionId);
  const departed = sdk();
  const current = mkSession({ id: sessionId, runtime: "sdk", state: "idle" });
  assert.equal(await reconcileCrashedCopilotSessions({ sessionPause: () => null, getSession: () => current }, drivers), 0);
  reopening = true;
  assert.equal(await repair(), 0);
  reopening = false;
  const probing = repair();
  reopening = true;
  assert.equal(await probing, 0, "a new owner during the departure check wins");
  assert.deepEqual(episode(), before);
  assert.deepEqual(sdk(), departed);
  assert.equal(getTaskSessionClosure(taskId), null);
  reopening = false;
  assert.equal(await repair(), 1);
  assert.equal(episode().state, "ending");
  assert.equal(await repair(), 0);
});

for (const change of ["turn_in_progress = 1", "driver_instance = 'replacement'"] as const) {
  test(`crash recovery rechecks the SDK row after departure inspection (${change})`, async () => {
    const { reconcileCrashedCopilotSessions } = await import("../src/server/copilot/recovery.ts");
    const { db, registry, taskId, sessionId, episode, sdk } = await deliveredCopilot(change);
    db.prepare("UPDATE sdk_sessions SET status = 'running', runtime_closed_at = 11 WHERE id = ?").run(sessionId);
    const repair = () => reconcileCrashedCopilotSessions(registry, { handleFor: () => null, reopening: () => false });
    const before = episode();
    db.exec("SAVEPOINT during_probe");
    try {
      const probing = repair();
      db.prepare(`UPDATE sdk_sessions SET ${change} WHERE id = ?`).run(sessionId);
      const changed = sdk();
      assert.equal(await probing, 0);
      assert.deepEqual(sdk(), changed);
      assert.deepEqual(episode(), before);
      assert.equal(getTaskSessionClosure(taskId), null);
    } finally {
      db.exec("ROLLBACK TO during_probe; RELEASE during_probe");
    }
    assert.equal(await repair(), 1);
    assert.equal(episode().state, "ending");
  });
}

test("crash recovery requests one closure for a departed legacy SDK session without a managed episode", async () => {
  const { reconcileCrashedCopilotSessions } = await import("../src/server/copilot/recovery.ts");
  const { db, h, taskId, sessionId } = await endedCopilot("legacy-crashed");
  db.prepare("UPDATE sdk_sessions SET status = 'running', turn_in_progress = 0, runtime_closed_at = 11 WHERE id = ?").run(sessionId);
  const repair = () => reconcileCrashedCopilotSessions(h.registry, { handleFor: () => null, reopening: () => false });
  assert.equal(await repair(), 1);
  assert.equal(getTaskSessionClosure(taskId)?.sessionId, sessionId);
  assert.equal(await repair(), 0);
});

test("startup recovery leaves a running SDK session untouched until it is suspended", async () => {
  const { db, taskId, sessionId, repair, episode, sdk } = await deliveredCopilot("running-sdk");
  const status = db.prepare("UPDATE sdk_sessions SET status = ? WHERE id = ?");
  status.run("running", sessionId);
  const before = { episode: episode(), sdk: sdk() };
  assert.equal(repair(), 0);
  assert.deepEqual(episode(), before.episode);
  assert.deepEqual(sdk(), before.sdk);
  assert.equal(getTaskSessionClosure(taskId), null);
  status.run("suspended", sessionId);
  assert.equal(repair(), 1);
  assert.equal(episode().state, "ending");
  assert.equal(repair(), 0);
});

for (const state of ["prepared", "adopted", "failed"] as const) {
  const retired = state !== "prepared";
  test(`startup preserves a delivered Copilot episode and SDK session for a ${retired ? "retired" : "pending"} transfer source (${state})`, async () => {
    const { transferForSource, transferRetiredSource } = await import("../src/server/session-transfers/store.ts");
    const { db, taskId, sessionId, repair, episode, sdk } = await deliveredCopilot(`transfer-${state}`);
    db.prepare(`INSERT INTO session_runtime_transfers
      (id, revision, source_session_id, note_key, task_id, state, reason, successor_session_id, facts_json, created_at, updated_at)
      VALUES (?, 1, ?, 'old-conversation', ?, ?, 'transfer', ?, '{}', 11, 11)`)
      .run(state, sessionId, taskId, state, state === "adopted" ? "successor" : null);
    assert.equal(transferForSource(sessionId) === null, retired);
    assert.equal(transferRetiredSource(sessionId), retired);
    const before = { episode: episode(), sdk: sdk() };
    const requests = repair();
    assert.deepEqual(episode(), before.episode);
    assert.deepEqual(sdk(), before.sdk);
    assert.equal(getTaskSessionClosure(taskId), null);
    assert.equal(requests, 0);
    // Positive control: this delivered episode is otherwise eligible for direct closure.
    db.prepare("DELETE FROM session_runtime_transfers WHERE source_session_id = ?").run(sessionId);
    assert.equal(repair(), 1);
    assert.equal(episode().state, "ending");
  });
}

for (const [reason, change] of [
  ["missing delivery", "delivery_outcome = NULL, delivery_at = NULL"],
  ["resume receipt", "receipt = 'pending-resume'"],
  ["refusal", "refusal = 'refused'"],
  ["existing disposition", "disposition = 'completed'"],
  ["different task", "task_id = 'other-task'"],
  ["different session", "session_id = 'sdk:other'"],
  ["recoverable state", "state = 'recoverable'"],
  ["superseded state", "state = 'superseded'"],
] as const) {
  test(`startup skips an ineligible managed Copilot episode with ${reason}`, async () => {
    const id = `guard-${reason}`;
    const { db, taskId, sessionId, repair, episode, sdk } = await deliveredCopilot(id);
    db.exec("SAVEPOINT eligibility");
    try {
      db.prepare(`UPDATE managed_episodes SET ${change} WHERE id = ?`).run(id);
      const before = { episode: episode(), sdk: sdk() };
      const requests = repair();
      assert.deepEqual(episode(), before.episode);
      assert.deepEqual(sdk(), before.sdk);
      assert.equal(getTaskSessionClosure(taskId), null);
      assert.equal(requests, 0, "do not even request an end for an ineligible episode");
      // The session-level restore lookup can also see a later live episode.
      // Its state must not stand in for the bound episode's own eligibility.
      db.prepare(`INSERT INTO managed_episodes
        (id, session_id, task_id, source, name, grants, attachments, provenance, state)
        SELECT ?, ?, task_id, source, name, grants, attachments, provenance, 'live'
        FROM managed_episodes WHERE id = ?`).run(`later-${id}`, sessionId, id);
      assert.equal(repair(), 0);
      assert.deepEqual(episode(), before.episode);
      assert.deepEqual(sdk(), before.sdk);
      assert.equal(getTaskSessionClosure(taskId), null);
    } finally {
      db.exec("ROLLBACK TO eligibility; RELEASE eligibility");
    }
    assert.equal(repair(), 1);
    assert.equal(episode().state, "ending", "removing only the guard restores eligibility");
    assert.equal(repair(), 0);
  });
}

for (const guard of ["later native completion", "later SDK completion", "awaiting agent rebind"] as const) {
  test(`startup preserves a delivered Copilot session with a pending guard (${guard})`, async () => {
    const { db, taskId, sessionId, repair, episode, sdk } = await deliveredCopilot(guard);
    const before = { episode: episode(), sdk: sdk() };
    db.exec("SAVEPOINT work_guard");
    try {
      if (guard === "awaiting agent rebind") {
        db.prepare("UPDATE session_work_episodes SET awaiting_agent_rebind = 1 WHERE session_id = ?").run(sessionId);
      } else {
        // The task completed at 10. This cycle is inactive and its later
        // completion alone must keep recovery from claiming the session.
        db.prepare(`INSERT INTO session_work_cycles (logical_key, generation, active, completed_at, updated_at)
          VALUES (?, 1, 0, 11, 11)`).run(guard === "later SDK completion" ? sessionId : "old-conversation");
      }
      assert.equal(repair(), 0);
      assert.deepEqual(episode(), before.episode);
      assert.deepEqual(sdk(), before.sdk);
      assert.equal(getTaskSessionClosure(taskId), null);
    } finally {
      db.exec("ROLLBACK TO work_guard; RELEASE work_guard");
    }
    assert.equal(repair(), 1);
    assert.equal(episode().state, "ending");
    assert.equal(repair(), 0);
  });
}

for (const [field, at, eligible] of [
  ["started_at", 9, true], ["started_at", 10, false], ["started_at", 11, false],
  ["prompted_at", 9, true], ["prompted_at", 10, true], ["prompted_at", 11, false],
] as const) {
  test(`recovery at task completion (10) with ${field} = ${at} ${eligible ? "closes" : "preserves"} the episode`, async () => {
    const { db, taskId, sessionId, repair, episode, sdk } = await deliveredCopilot(`${field}-${at}`);
    db.prepare(`UPDATE session_work_episodes SET ${field} = ? WHERE session_id = ?`).run(at, sessionId);
    const before = { episode: episode(), sdk: sdk() };
    assert.equal(repair(), eligible ? 1 : 0);
    if (eligible) assert.equal(episode().state, "ending");
    else assert.deepEqual(episode(), before.episode);
    assert.deepEqual(sdk(), before.sdk);
    assert.equal(getTaskSessionClosure(taskId), null);
    assert.equal(repair(), 0);
  });
}

test("a later native completion cannot settle an active SDK generation after launch", async () => {
  const { db, taskId, sessionId, repair, episode, sdk } = await deliveredCopilot("active-generation");
  const { markWorkCycleActive, completeWorkCycle } = await import("../src/server/db.ts");
  markWorkCycleActive(sessionId, 2);
  completeWorkCycle(sessionId, 3, 3);
  const active = markWorkCycleActive(sessionId, 4);
  assert.equal(active.active, true);
  assert.equal(active.generation, 1);
  markWorkCycleActive("old-conversation", 5);
  completeWorkCycle("old-conversation", 6, 6);
  const before = { episode: episode(), sdk: sdk() };
  assert.equal(repair(), 0);
  assert.deepEqual(episode(), before.episode);
  assert.deepEqual(sdk(), before.sdk);
  assert.equal(getTaskSessionClosure(taskId), null);

  // Only generation zero can be the initial marker settled by native completion.
  db.prepare("UPDATE session_work_cycles SET generation = 0 WHERE logical_key = ?").run(sessionId);
  assert.equal(repair(), 1);
  assert.equal(episode().state, "ending");
  assert.equal(repair(), 0);
});

test("a spoken hold on the native conversation alone protects a delivered Copilot episode", async () => {
  const { db, taskId, sessionId, repair, episode, sdk } = await deliveredCopilot("native-spoken-hold");
  const { markWorkCycleActive, completeWorkCycle, hasDeliveredSpokenHold } = await import("../src/server/db.ts");
  const nativeId = "old-conversation";
  markWorkCycleActive(nativeId, 3);
  completeWorkCycle(nativeId, 5, 5);
  const hold = db.prepare("UPDATE session_work_cycles SET spoken_hold = ? WHERE logical_key = ?");
  hold.run(1, nativeId);
  assert.equal(hasDeliveredSpokenHold(sessionId), false);
  assert.equal(hasDeliveredSpokenHold(nativeId), true);
  const before = { episode: episode(), sdk: sdk() };
  assert.equal(repair(), 0);
  assert.deepEqual(episode(), before.episode);
  assert.deepEqual(sdk(), before.sdk);
  assert.equal(getTaskSessionClosure(taskId), null);
  hold.run(0, nativeId);
  assert.equal(repair(), 1);
  assert.equal(episode().state, "ending");
  assert.equal(repair(), 0);
});

test("startup distinguishes an obsolete SDK launch marker from active Copilot work", async () => {
  const { db, sessionId, repair, episode } = await deliveredCopilot("launch-marker");
  const { markWorkCycleActive, completeWorkCycle } = await import("../src/server/db.ts");
  // Work began under the SDK id before the first native conversation bound.
  markWorkCycleActive(sessionId, 2);
  markWorkCycleActive("old-conversation", 3);
  repair();
  assert.equal(episode().state, "live");
  completeWorkCycle("old-conversation", 5, 5);
  const update = db.prepare("UPDATE session_work_cycles SET updated_at = ?, spoken_hold = ? WHERE logical_key = ?");
  update.run(6, 0, sessionId);
  repair();
  assert.equal(episode().state, "live", "later SDK activity wins");
  update.run(2, 1, sessionId);
  repair();
  assert.equal(episode().state, "live", "a spoken handoff is still pending");
  update.run(2, 0, sessionId);
  repair();
  assert.equal(episode().state, "ending", "the native completion supersedes the launch marker");
});

test("the launch inputs hash changes with the digest, the version or the Persona guidance", () => {
  const persona = BUILTIN_PERSONAS.find((entry) => entry.id === "builtin:copilot")!;
  assert.ok(persona.guidanceMarkdown.length > 0);
  const inputs = { digestHash: COPILOT_DIGEST_HASH, version: SERVICE_VERSION, personaGuidance: persona.guidanceMarkdown };
  // This build's default is exactly these inputs.
  assert.equal(copilotLaunchInputsHash(inputs), LAUNCH_INPUTS_HASH);
  assert.notEqual(copilotLaunchInputsHash({ ...inputs, digestHash: "another" }), LAUNCH_INPUTS_HASH);
  assert.notEqual(copilotLaunchInputsHash({ ...inputs, version: `${SERVICE_VERSION}-next` }), LAUNCH_INPUTS_HASH);
  assert.notEqual(copilotLaunchInputsHash({ ...inputs, personaGuidance: `${persona.guidanceMarkdown}\nOne more rule.` }), LAUNCH_INPUTS_HASH);
});

test("saving an override restarts Copilot on the new revision", async () => {
  const { h, s, run: before } = await idleCopilot();
  const profile = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  assert.equal(h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, profile.revision, { loop: { spendCapUsd: 3 } }).ok, true);
  s.supervisor.profileChanged();
  await settle();
  const after = liveRuns();
  assert.equal(after.length, 1);
  assert.notEqual(after[0]!.id, before.id);
  assert.equal(store.getResidentRun(after[0]!.id)!.run.profileRevision, profile.revision + 1);
});

// ---- Phase 5: self-edit restart, the shipped fallback, and fallback moves ----

test("a self-edit restart waits for the turn that asked to end, then completes the old run and launches", async () => {
  const { h, s, run: first, task, session } = await idleCopilot();
  // The tool call is inside a turn: the session is busy.
  h.registry.applyDriverEvent(session.id, { kind: "state", state: "working", activity: null });
  clock += COPILOT_SHORT_RUN_MS + 1;
  assert.deepEqual(await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "self-edit", { runId: first.id }), { ok: true });
  await settle();
  assert.equal(liveRuns()[0]?.id, first.id, "nothing ends mid-turn");
  assert.equal(s.supervisor.status().waitingForIdle, "restart");
  assert.equal(s.completed.length, 0);
  // The turn ends.
  h.registry.applyDriverEvent(session.id, { kind: "turn_done", usage: null });
  await settle();
  assert.equal(liveRuns().length, 1);
  assert.notEqual(liveRuns()[0]!.id, first.id);
  assert.match(liveRuns()[0]!.request, /^copilot:restart:/);
  assert.deepEqual(s.completed, [`${task.id}:Restarted on Copilot's new settings or knowledge.`], "the old conversation completes without asking");
  assert.deepEqual(s.closures, [session.id]);
  // A self-edit naming a run that was already replaced changes nothing.
  assert.deepEqual(await s.supervisor.restartSystemResident(COPILOT_PROFILE_ID, "self-edit", { runId: first.id }), { ok: true });
  assert.equal(s.supervisor.status().waitingForIdle, null);
});

test("Copilot ships GPT-6.1 Terra at extra-high effort and ignores it with the preview off", async () => {
  const { ResidentProfileRevisionSchema } = await import("../src/shared/residents.ts");
  const { residentLaunchExecution } = await import("../src/server/residents/fallback.ts");
  const copilot = BUILTIN_RESIDENTS.find((builtin) => builtin.id === COPILOT_PROFILE_ID)!;
  assert.deepEqual(copilot.settings.execution.fallback, {
    agent: "codex", model: "gpt-6.1-terra", effort: "xhigh",
    triggers: ["harness-unavailable", "provider-exhausted"], returnPolicy: "next-wake",
  });
  assert.equal(ResidentProfileRevisionSchema.safeParse(copilot.settings).success, true);
  const signedOut = {
    present: async () => true,
    accountProblem: async () => "signed out",
    usageBlockedUntil: async () => null,
  };
  // With `resident-model-fallback` off, a signed-out Claude Code still launches the primary.
  assert.deepEqual(await residentLaunchExecution(copilot.settings, signedOut, false), { slot: "primary", reason: null });
  assert.equal((await residentLaunchExecution(copilot.settings, signedOut, true)).slot, "fallback");
  // The fallback the system-harness rule cannot run yet never stops the primary from launching.
  const h = harness();
  assert.equal(h.residents.settingsProblem(store.getResidentProfile(COPILOT_PROFILE_ID)!.settings), null);
  // The shipped fallback is the only one: an override naming another, or none, is refused and nothing is stored.
  const before = store.getResidentProfile(COPILOT_PROFILE_ID)!;
  for (const fallback of [{ agent: "codex", model: "gpt-5.5", effort: "high" }, null]) {
    const refused = h.residents.writeProfileOverrides(COPILOT_PROFILE_ID, before.revision, { execution: { fallback } } as never);
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.status, 400);
    assert.match(!refused.ok ? refused.error : "", /model fallback ships with Mission Control/);
  }
  assert.equal(store.getResidentProfile(COPILOT_PROFILE_ID)!.revision, before.revision);
});

test("a fallback move's end is not a failure, and the supervisor adopts the run the move launched", async () => {
  const { RESIDENT_FALLBACK_PAUSE_REASON, residentFallbackRequestId } = await import("../src/shared/residents.ts");
  const h = harness();
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const first = liveRuns()[0]!;
  // The move pauses the run, ends it to free the one live slot, then launches its replacement.
  openDb().prepare("UPDATE resident_runs SET pause_reason = ? WHERE id = ?").run(RESIDENT_FALLBACK_PAUSE_REASON, first.id);
  h.residents.endRun(first.id);
  await settle();
  assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.failures, 0, "a run that ran for seconds before moving is not a failure");
  assert.equal(s.pending()[0]?.ms, COPILOT_RELAUNCH_DELAY_MS, "only the safety-net relaunch is armed");
  const moved = await h.residents.launch(COPILOT_PROFILE_ID, { repoRoot: null, requestId: residentFallbackRequestId(first.id), answerWhen: "accepted" }, { systemLaunch: true });
  assert.equal(moved.ok, true);
  await settle();
  const replacement = liveRuns()[0]!;
  // The safety net fires with the replacement live: it is adopted, not restarted.
  await s.fire();
  assert.deepEqual(liveRuns().map((run) => run.id), [replacement.id]);
  assert.equal(readSystemResidentSupervision(COPILOT_PROFILE_ID)?.runId, replacement.id);
  assert.equal(s.supervisor.status().waitingForIdle, null);
  assert.equal(s.completed.length, 0);
});

test("on a fallback that cannot withhold its built-in tools, Copilot runs with no connectors; an ordinary resident keeps its own", async () => {
  const { residentFallbackSettings } = await import("../src/shared/residents.ts");
  const copilot = store.getResidentProfile(COPILOT_PROFILE_ID)!.settings;
  const withConnector = { ...copilot, mcp: { ...copilot.mcp, inheritDefaults: true, selected: [{ source: "custom" as const, id: "github" }] } };
  assert.deepEqual(residentFallbackSettings(withConnector).mcp, { ...copilot.mcp, nativeSources: "pinned", inheritDefaults: false, selected: [] });
  assert.equal(residentFallbackSettings(withConnector).execution.agent, "codex");
  // Its primary keeps them: a wake there refuses each connector call before it is made.
  assert.deepEqual(withConnector.mcp.selected, [{ source: "custom", id: "github" }]);
  const ordinary = { ...withConnector, identity: { ...withConnector.identity, system: false } };
  assert.deepEqual(residentFallbackSettings(ordinary).mcp.selected, [{ source: "custom", id: "github" }]);
});

test("a failed move leaves Copilot in its original live slot", async (t) => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  const { ResidentFallback } = await import("../src/server/residents/fallback.ts");
  const loopStore = await import("../src/server/residents/loop-store.ts");
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  // Claude Code reads as present and signed in, so Copilot starts on its primary, wherever this runs.
  const available = { present: async () => true, accountProblem: async () => null, usageBlockedUntil: async () => null };
  const h = harness({ current: "start" }, available);
  const s = supervise(h);
  s.supervisor.start();
  await settle();
  const first = liveRuns()[0]!;
  const taskId = store.getResidentRun(first.id)!.run.taskId;
  const task = h.registry.getTask(taskId)!;
  h.registry.registerSdkSession({ id: `sdk:${taskId}`, taskId, name: task.title, agent: task.agent, cwd: "/copilot",
    agentSessionId: "native-copilot", initialState: "idle" });
  h.registry.upsertTask({ ...task, sessionId: `sdk:${taskId}` });
  const submitted: Array<{ sessionId: string; text: string }> = [];
  const completedTasks: string[] = [];
  const fallback = new ResidentFallback({
    registry: {
      getTask: (id) => h.registry.getTask(id),
      getSession: id => h.registry.getSession(id),
      subscribe: (fn) => h.registry.subscribe(fn),
      onDriverTurnDone: () => () => {},
      onTurnDelivered: () => () => {},
    },
    residents: h.residents,
    pause: (id, reason) => loopStore.pauseResident(id, reason),
    resume: id => loopStore.resumeResident(id, false, null, Date.now()),
    submit: (sessionId, text) => { submitted.push({ sessionId, text }); return { ok: true }; },
    completeTask: async (taskId) => { completedTasks.push(taskId); },
    availability: available,
    enabled: () => true,
  });
  fallback.start();
  t.after(() => fallback.stop());

  h.mode.current = "fail";
  const outcome = await fallback.relaunchOnFallback(first.id, "Claude Code usage limit", "what is blocked right now?", clock);
  assert.ok(!outcome.ok && "result" in outcome && outcome.result.state === "failed", JSON.stringify(outcome));
  await settle();
  assert.deepEqual(completedTasks, []);
  assert.deepEqual(submitted, []);
  assert.equal(liveRuns()[0]!.id, first.id);
  assert.equal(store.liveSystemResidentRunId(COPILOT_PROFILE_ID), first.id);
});
