import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { ResidentWorkspaceError } from "../src/server/harness/resident-workspace.ts";
import { unexpectedActiveSdkDelivery } from "./helpers/pending-turn-sender.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { mkSession, mkTask, mkTaskSummary } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import type { Persona } from "../src/shared/workflow.ts";
import type { ServerEvent, Session } from "../src/shared/types.ts";
import type { SdkTurnFailure } from "../src/server/harness/types.ts";

// The resident model fallback (`resident-model-fallback`): the schema, the drivers' `exhausted`
// mapping, the launch-time trigger, the mid-run move and the return. A real Registry, TaskManager
// and resident store; only the dispatcher, the harness probes and the session view are stand-ins.

ensureNativeStateLockAddon();

const home = tempDir("mission-residents-fallback-");
process.env.HARNESS_HOME = home;

const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { residentWorkspaceForTask, residentStateForTask } = await import("../src/server/residents/launch.ts");
const { dispatchPermissionMode } = await import("../src/server/dispatcher.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
const { RESIDENT_LAUNCH_TASK_CREATE, TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ResidentManager } = await import("../src/server/residents/manager.ts");
const { ResidentFallback, residentLaunchExecution } = await import("../src/server/residents/fallback.ts");
const store = await import("../src/server/residents/store.ts");
const loopStore = await import("../src/server/residents/loop-store.ts");
const { upsertSdkSession } = await import("../src/server/sdk/store.ts");
const { openDb, createPendingTurn, listPendingTurns } = await import("../src/server/db.ts");
const { codexTurnFailure } = await import("../src/server/harness/codex/sdk.ts");
const { CLAUDE_FIVE_HOUR_WINDOW_MS, claudeUsageBlockedUntil } = await import("../src/server/harness/claude/sdk.ts");
const {
  RESIDENT_FALLBACK_PAUSE_REASON,
  RESIDENT_OPERATOR_PAUSE_REASON,
  RESIDENT_RETURN_PAUSE_REASON,
  ResidentExecutionFallbackSchema,
  ResidentExecutionSectionSchema,
  ResidentProfileRevisionSchema,
  residentFallbackRequestId,
  residentFallbackSettings,
  residentLaunchInput,
  residentRunSummary,
} = await import("../src/shared/residents.ts");
const { RESIDENT_LOOP_SETTINGS_FLAG_ID, RESIDENT_MODEL_FALLBACK_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");

type Registry = InstanceType<typeof Registry>;
type Manager = InstanceType<typeof ResidentManager>;
type Fallback = InstanceType<typeof ResidentFallback>;
type Availability = NonNullable<ConstructorParameters<typeof ResidentFallback>[0]["availability"]>;

const PERSONA: Persona = {
  id: "builtin:fleet-triage", name: "Fleet Triage", normalizedName: "fleet triage", description: "Watches.",
  guidanceMarkdown: "You watch the fleet.", runner: null, model: null, effort: null, revision: 1,
  archivedAt: null, createdAt: 0, updatedAt: 0, provenance: null, builtin: true,
};
const REPO = "/work/mission-control";

const FALLBACK = { agent: "codex", model: "gpt-5.6-terra", effort: "medium" } as const;

function settings(over: { fallback?: object | null; loop?: object; name?: string; authority?: object; mcp?: object } = {}) {
  return ResidentProfileRevisionSchema.parse({
    identity: { name: over.name ?? "Groomer" },
    persona: { personaId: PERSONA.id },
    execution: { agent: "claude", model: "claude-sonnet-5-5", effort: "medium", fallback: over.fallback === undefined ? FALLBACK : over.fallback },
    authority: over.authority, mcp: over.mcp,
    workspace: { defaultRepoRoot: REPO },
    ...(over.loop ? { loop: over.loop } : {}),
  });
}

// ---- pure contracts ----

test("a revision saved before the fallback existed parses with none, and a fallback fills its defaults", () => {
  const old = ResidentProfileRevisionSchema.parse({ identity: { name: "Old" }, persona: { personaId: "p" }, execution: { agent: "claude", model: null, effort: null } });
  assert.equal(old.execution.fallback, undefined);
  const parsed = ResidentExecutionFallbackSchema.parse({ agent: "codex" });
  assert.deepEqual(parsed, { agent: "codex", model: null, effort: null, triggers: ["harness-unavailable", "provider-exhausted"], returnPolicy: "next-wake" });
  // Triggers are kept in registry order, once each.
  assert.deepEqual(ResidentExecutionFallbackSchema.parse({ agent: "codex", triggers: ["provider-exhausted", "provider-exhausted"] }).triggers, ["provider-exhausted"]);
});

test("a fallback on the primary's own harness, with no trigger, or an effort its harness lacks is refused", () => {
  const same = ResidentExecutionSectionSchema.safeParse({ agent: "claude", fallback: { agent: "claude" } });
  assert.equal(same.success, false);
  assert.match(same.success ? "" : same.error.issues[0]!.message, /different harness/);
  assert.equal(ResidentExecutionFallbackSchema.safeParse({ agent: "codex", triggers: [] }).success, false);
  assert.equal(ResidentExecutionFallbackSchema.safeParse({ agent: "codex", returnPolicy: "never" }).success, false);
  assert.equal(ResidentExecutionFallbackSchema.safeParse({ agent: "codex", effort: "max" }).success, false, "Codex offers no max effort");
});

test("a fallback run reads the fallback's harness, model and effort, and an MCP section that harness can launch", () => {
  const base = ResidentProfileRevisionSchema.parse({
    identity: { name: "Groomer" }, persona: { personaId: "p" },
    execution: { agent: "claude", model: "claude-sonnet-5-5", effort: "high", fallback: FALLBACK },
    mcp: {
      nativeSources: "pinned", inheritDefaults: true,
      selected: [
        { source: "global", agent: "claude", name: "linear" },
        { source: "custom", id: "00000000-0000-4000-8000-000000000001" },
        { source: "custom", id: "00000000-0000-4000-8000-000000000002" },
      ],
    },
  });
  const effective = residentFallbackSettings(base);
  assert.deepEqual(
    { agent: effective.execution.agent, model: effective.execution.model, effort: effective.execution.effort },
    { agent: "codex", model: "gpt-5.6-terra", effort: "medium" },
  );
  assert.deepEqual(effective.mcp, base.mcp, "retain source selections for snapshot resolution");
  assert.equal(effective.identity, base.identity, "every other section is the revision's own");
  assert.equal(residentFallbackSettings(settings({ fallback: null })).execution.agent, "claude", "no fallback, no change");
});

function turnError(message: string, codexErrorInfo: string): Parameters<typeof codexTurnFailure>[0] {
  return { message, codexErrorInfo, additionalDetails: null, misalignment: null } as unknown as Parameters<typeof codexTurnFailure>[0];
}

test("Codex reports a spent account as exhausted, and a context overflow or capacity as something else", () => {
  assert.deepEqual(codexTurnFailure(turnError("You've hit your usage limit.", "usageLimitExceeded")),
    { kind: "exhausted", message: "You've hit your usage limit." });
  assert.deepEqual(codexTurnFailure(turnError("", "organizationSpendLimitExceeded")),
    { kind: "exhausted", message: "Codex usage limit reached." });
  assert.deepEqual(codexTurnFailure(turnError("stream error: insufficient_quota", "other")),
    { kind: "exhausted", message: "stream error: insufficient_quota" });
  // An overflow is the conversation's problem, never usage: it is explained, and moves nothing.
  assert.equal(codexTurnFailure(turnError("context_length_exceeded", "contextWindowExceeded"))?.kind, "context_overflow");
  assert.equal(codexTurnFailure(turnError("Your input exceeds the context window of this model.", "other"))?.kind, "context_overflow");
  assert.equal(codexTurnFailure(turnError("Selected model is at capacity.", "serverOverloaded"))?.kind, "capacity");
});

test("only a used-up Claude window blocks a return, until it resets", () => {
  const now = 1_800_000_000_000;
  const at = (ms: number) => (now + ms) / 1000;
  const reading = {
    fiveHour: { usedPercentage: 100, resetsAt: at(3_600_000) },
    sevenDay: { usedPercentage: 60, resetsAt: at(5 * 86_400_000) },
    updatedAt: now,
  };
  assert.equal(claudeUsageBlockedUntil(reading, now), now + 3_600_000, "the weekly window is not used up, so it does not hold the return");
  assert.equal(claudeUsageBlockedUntil(reading, now + 3_600_001), null, "once the used-up window resets, nothing blocks");
  assert.equal(claudeUsageBlockedUntil({ ...reading, sevenDay: { usedPercentage: 100, resetsAt: at(86_400_000) } }, now), now + 86_400_000, "the latest used-up reset wins");
  assert.equal(claudeUsageBlockedUntil(null, now), null);
});

test("after a usage limit, a return waits for a reading newer than the limit, not a stale cache", () => {
  const now = 1_800_000_000_000;
  const exhaustedAt = now - 60_000;
  const at = (ms: number) => (now + ms) / 1000;
  // The cache predates the limit and says nothing is used up: without the exhaustion time it
  // would let the run back at once, and the primary would refuse it again.
  const stale = { fiveHour: { usedPercentage: 40, resetsAt: at(2 * 3_600_000) }, sevenDay: null, updatedAt: exhaustedAt - 1 };
  assert.equal(claudeUsageBlockedUntil(stale, now), null, "the stale reading alone blocks nothing");
  assert.equal(claudeUsageBlockedUntil(stale, now, exhaustedAt), now + 2 * 3_600_000, "held until the cached five-hour reset after the limit");
  const pastReset = { ...stale, fiveHour: { usedPercentage: 40, resetsAt: (exhaustedAt - 1_000) / 1000 } };
  assert.equal(claudeUsageBlockedUntil(pastReset, now, exhaustedAt), exhaustedAt + CLAUDE_FIVE_HOUR_WINDOW_MS, "a reset before the limit says nothing; the hold is a full window");
  assert.equal(claudeUsageBlockedUntil(null, now, exhaustedAt), exhaustedAt + CLAUDE_FIVE_HOUR_WINDOW_MS, "no reading at all holds a full window");
  assert.equal(claudeUsageBlockedUntil(null, exhaustedAt + CLAUDE_FIVE_HOUR_WINDOW_MS + 1, exhaustedAt), null, "and lets go once it has passed");
  // A reading taken after the limit decides on its own.
  const fresh = { fiveHour: { usedPercentage: 3, resetsAt: at(4 * 3_600_000) }, sevenDay: null, updatedAt: now };
  assert.equal(claudeUsageBlockedUntil(fresh, now, exhaustedAt), null, "a newer reading that has room lets it back");
  assert.equal(claudeUsageBlockedUntil({ ...fresh, fiveHour: { usedPercentage: 100, resetsAt: at(3_600_000) } }, now, exhaustedAt), now + 3_600_000);
});

// ---- the daemon half ----

const managers: Manager[] = [];
const fallbacks: Fallback[] = [];
afterEach(async () => {
  for (const fallback of fallbacks.splice(0)) await fallback.stop();
  for (const manager of managers.splice(0)) await manager.stop();
});
beforeEach(() => {
  openDb().exec("DELETE FROM resident_runs; DELETE FROM resident_profile_revisions; DELETE FROM resident_profiles; DELETE FROM sdk_sessions; DELETE FROM tasks;");
});

interface Probe {
  opening?: string;
  noticeFailure?: Error;
  beforeDispatchFailure?: (taskId: string) => void;
  refreshResidentWorkspace?: (id: string) => Promise<void> | undefined;
  verifyResidentWorkspace?: Availability["verifyResidentWorkspace"];
  present: boolean;
  signedOut: boolean;
  blockedUntil: number | null;
  calls: number;
  /** Harnesses missing whatever `present` says. */
  missing?: Set<string>;
  /** The exhaustion time each usage check was asked about. */
  exhaustedAt?: Array<number | null>;
}

function availability(probe: Probe): Availability {
  return {
    verifyResidentWorkspace: probe.verifyResidentWorkspace,
    present: async (agent) => probe.present && !probe.missing?.has(agent),
    accountProblem: async () => (probe.signedOut ? "Claude Code is not signed in" : null),
    usageBlockedUntil: async (_agent, _now, exhaustedAt) => {
      probe.calls += 1;
      (probe.exhaustedAt ??= []).push(exhaustedAt);
      return probe.blockedUntil;
    },
  };
}

function harness(probe: Probe = { present: true, signedOut: false, blockedUntil: null, calls: 0 }, personas: readonly Persona[] = [PERSONA]) {
  const registry = new Registry();
  const stopped: string[] = [];
  const supervisor = {
    handleFor: (id: string) => registry.getSession(id)?.state === "idle" ? {} : null,
    taskLiveness: () => false,
    reopening: () => false,
    requestStop: () => {},
    stop: async (id: string) => {
      stopped.push(id);
      registry.applyDriverEvent(id, { kind: "exited", reason: "closed", resumable: false });
    },
  };
  const tasks = new TaskManager(registry, {}, supervisor as unknown as ConstructorParameters<typeof TaskManager>[2]);
  /** Harnesses whose tasks the dispatcher refuses, after every check before it has passed. */
  const clicks = new Set<string>();
  const applied = new Set<string>();
  const refuseDispatch = new Set<string>();
  const notices: Array<{ title: string; body: string }> = [];
  (tasks as unknown as { dispatcher: { dispatch(id: string): Promise<void> } }).dispatcher = {
    async dispatch(id) {
      await Promise.resolve();
      const task = registry.getTask(id)!;
      if (refuseDispatch.has(task.agent)) {
        probe.beforeDispatchFailure?.(id);
        registry.upsertTask({ ...task, status: "failed", error: `${task.agent} could not be dispatched`, updatedAt: Date.now() });
        return;
      }
      try {
        if (await residentWorkspaceForTask(task.agent, id, dispatchPermissionMode(task.agent), {
          cwd: `/worktrees/${id}`, extraDirs: [], residentStateDir: await residentStateForTask(id),
        }, probe.verifyResidentWorkspace)) applied.add(`sdk:${id}`);
      } catch (error) {
        registry.upsertTask({ ...task, status: "failed", error: String(error), updatedAt: Date.now() });
        return;
      }
      const hold = probe.opening && store.residentOpeningForTask(id, `sdk:${id}`);
      if (hold) hold(probe.opening!);
      upsertSdkSession({
        id: `sdk:${id}`, agent: task.agent, agentSessionId: `native-${id}`, cwd: `/worktrees/${id}`, taskId: id,
        model: task.model, effort: task.effort, permissionMode: null, status: "starting", turnInProgress: !hold,
      });
      registry.registerSdkSession({
        id: `sdk:${id}`, taskId: id, agent: task.agent, agentSessionId: `native-${id}`,
        cwd: `/worktrees/${id}`, name: task.title, initialState: "idle", permissionMode: dispatchPermissionMode(task.agent),
      });
      registry.upsertTask({ ...task, status: "running", sessionId: `sdk:${id}` });
    },
  };
  const residents = new ResidentManager({
    registry,
    postNotice: notice => {
      if (probe.noticeFailure) throw probe.noticeFailure;
      notices.push(notice);
    },
    createTask: (input, internal) => tasks.create(input, internal, RESIDENT_LAUNCH_TASK_CREATE),
    persona: (id) => personas.find(persona => persona.id === id) ?? null,
    resolveRepoRoot: async () => ({ ok: true as const, repoRoot: REPO }),
    refreshOpening: key => registry.refreshPendingTurns(key),
    residentWorkspaceApplied: id => applied.has(id),
    refreshResidentWorkspace: id => probe.refreshResidentWorkspace?.(id),
    authorizeLaunch: async ({ requestId }) => clicks.delete(requestId),
    launchResponseWaitMs: 5_000,
    availability: availability(probe),
  });
  residents.start();
  managers.push(residents);
  return { registry, residents, tasks, clicks, stopped, probe, refuseDispatch, applied, notices };
}

type Harness = ReturnType<typeof harness>;

function restoreSession(h: Harness, taskId: string, conversation = `native-${taskId}`, cwd = `/worktrees/${taskId}`, id = `sdk:${taskId}`) {
  const task = h.registry.getTask(taskId)!;
  h.applied.add(id);
  h.registry.registerSdkSession({
    id, taskId, agent: task.agent, name: task.title, initialState: "idle",
    permissionMode: dispatchPermissionMode(task.agent), agentSessionId: conversation, cwd,
  });
  h.registry.upsertTask({ ...task, status: "running", sessionId: id });
  return id;
}

/** The view of each resident session the fallback reads: idle unless a test says otherwise. */
function sessionsView(h: Harness) {
  const overrides = new Map<string, Partial<Session>>();
  const turnDone: Array<(event: { sessionId: string; failure: SdkTurnFailure | null }) => void> = [];
  const delivered: Array<(event: { sessionId: string; turnId: string; deliveredAt: number; humanText?: string }) => void> = [];
  const events = new Set<(event: ServerEvent) => void>();
  const getSession = (id: string): Session | undefined => {
    const task = h.registry.listTasks().find((candidate) => candidate.sessionId === id);
    if (!task) return undefined;
    return mkSession({
      ...h.registry.getSession(id), id, runtime: "sdk", state: "idle", terminals: [], pendingTurns: [],
      task: mkTaskSummary({ id: task.id, kind: "resident" }), ...overrides.get(id),
    });
  };
  return {
    overrides,
    registry: {
      getTask: (id: string) => h.registry.getTask(id),
      getSession,
      subscribe: (fn: (event: ServerEvent) => void) => {
        const off = h.registry.subscribe(fn);
        events.add(fn);
        return () => { off(); events.delete(fn); };
      },
      onDriverTurnDone: (fn: (typeof turnDone)[number]) => { turnDone.push(fn); return () => {}; },
      onTurnDelivered: (fn: (typeof delivered)[number]) => { delivered.push(fn); return () => {}; },
    },
    sending(sessionId: string, text: string) {
      overrides.set(sessionId, { pendingTurns: [{
        id: `t-${text}`, noteKey: getSession(sessionId)!.agentSessionId!, text, state: "sending",
        seq: 1, revision: 1, createdAt: 1, updatedAt: 1, claimedAt: 1, lastError: null,
      }] });
    },
    deliverHuman(sessionId: string, text: string) { for (const fn of delivered) fn({ sessionId, turnId: `t-${text}`, deliveredAt: 1, humanText: text }); },
    endTurn(sessionId: string, failure: SdkTurnFailure | null) { for (const fn of turnDone) fn({ sessionId, failure }); },
    emitSession(sessionId: string) { const session = getSession(sessionId)!; for (const fn of events) fn({ type: "session_upsert", session } as ServerEvent); },
    removeSession(id: string) { for (const fn of events) fn({ type: "session_remove", id } as ServerEvent); },
  };
}

type FallbackDeps = ConstructorParameters<typeof ResidentFallback>[0];

function fallbackFor(
  h: Harness,
  view: ReturnType<typeof sessionsView>,
  enabled = true,
  over: { submit?: FallbackDeps["submit"]; resume?: FallbackDeps["resume"] } = {},
) {
  const submitted: Array<{ sessionId: string; text: string }> = [];
  const completed: Array<{ taskId: string; outcome: string }> = [];
  const fallback = new ResidentFallback({
    registry: view.registry,
    residents: h.residents,
    pause: (runId, reason) => loopStore.pauseResident(runId, reason),
    resume: over.resume ?? ((runId) => loopStore.resumeResident(runId, false, null, Date.now())),
    submit: (sessionId, text, join, runId) => {
      submitted.push({ sessionId, text });
      if (over.submit) return over.submit(sessionId, text, join, runId);
      join?.();
      return { ok: true };
    },
    completeTask: async (taskId, outcome, sessionId, join) => {
      await h.tasks.completeReplacedResident(taskId, outcome, sessionId, join);
      completed.push({ taskId, outcome });
    },
    availability: availability(h.probe),
    enabled: () => enabled,
  });
  fallback.start();
  fallbacks.push(fallback);
  return { fallback, submitted, completed };
}

function profile(h: Harness, over: Parameters<typeof settings>[0] = {}) {
  const created = h.residents.createProfile(settings(over));
  assert.equal(created.ok, true, created.ok ? "" : created.error);
  return created.ok ? created.profile : assert.fail("profile");
}

async function launched(h: Harness, profileId: string, requestId: string) {
  const outcome = await h.residents.launch(profileId, { repoRoot: REPO, requestId });
  if (!("result" in outcome) || outcome.result.state !== "launched") assert.fail(JSON.stringify(outcome));
  return outcome.result.run;
}

async function until<T>(read: () => T | null | undefined, what: string, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(10);
  }
}

for (const nativeSources of ["pinned", "all"] as const) test(`launch-time fallback checks both roots and transfers only a clicked read grant with ${nativeSources} MCP`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const roots: string[] = [];
  const h = harness({ present: true, signedOut: true, blockedUntil: null, calls: 0,
    verifyResidentWorkspace: async (agent, input) => {
      assert.equal(agent, "claude");
      assert.equal(input.model, "claude-sonnet-5-5");
      roots.push(input.cwd);
      return true;
    },
  });
  const { fallback } = fallbackFor(h, sessionsView(h));
  const { parseClaudeServer } = await import("../src/server/residents/mcp-catalog.ts");
  const { runMcpSnapshot } = await import("../src/server/residents/mcp-store.ts");
  h.residents.mcpCatalog.read = async agent => {
    assert.equal(nativeSources, "pinned", "the native launch must leave each harness's catalog to that harness");
    assert.equal(agent, "claude");
    return { agent, problem: null, readAt: Date.now(), servers: [parseClaudeServer("portable", { command: "original" }, {})] };
  };
  const p = profile(h, { authority: { inspectOtherSessions: true }, mcp: { nativeSources, inheritDefaults: true } });
  h.clicks.add("trusted");
  const launch = () => h.residents.launch(p.id, { requestId: "trusted", repoRoot: REPO }, { mayConsumeControlClick: true });
  const [first, replay] = await Promise.all([launch(), launch()]);
  assert.ok(first.ok && first.result.state === "launched", JSON.stringify(first));
  const run = first.result.run;
  assert.ok(replay.ok && replay.result.run.id === run.id);
  assert.equal(run.executionSlot, "fallback");
  const pinned = runMcpSnapshot(run.id);
  assert.equal(h.residents.mcpLaunchForTask(h.registry.getTask(run.taskId)!)?.nativeSources, nativeSources);
  assert.deepEqual(pinned?.map(server => server.name), nativeSources === "pinned" ? ["portable"] : []);
  assert.deepEqual(h.notices.map(notice => notice.title), nativeSources === "all" ? ["Groomer switched to Codex"] : []);
  assert.deepEqual(roots, [REPO, `/worktrees/${run.taskId}`]);
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  assert.ok(h.registry.sessionControlEnabled(from, "read"));
  assert.ok(!h.registry.sessionControlEnabled(from, "control"));
  h.residents.mcpCatalog.read = async () => assert.fail("return must use the pinned snapshot");
  h.probe.signedOut = false;
  const back = await fallback.relaunchOnPrimary(run.id);
  assert.ok("result" in back && back.result.state === "launched", JSON.stringify(back));
  assert.deepEqual(runMcpSnapshot(back.result.run.id), pinned);
  assert.equal(h.residents.mcpLaunchForTask(h.registry.getTask(back.result.run.taskId)!)?.nativeSources, nativeSources);
  const to = h.registry.getTask(back.result.run.taskId)!.sessionId!;
  assert.ok(h.registry.sessionControlEnabled(to, "read"));
  assert.ok(!h.registry.sessionControlEnabled(to, "control"));
  assert.deepEqual(h.notices.map(notice => notice.title), nativeSources === "all"
    ? ["Groomer switched to Codex", "Groomer switched to Claude Code"] : []);
});

test("a direct all-native fallback posts one switch notice without granting session control absent a click", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness({
    present: true, signedOut: true, blockedUntil: null, calls: 0,
    verifyResidentWorkspace: async () => true,
  });
  const p = profile(h, { authority: { inspectOtherSessions: true }, mcp: { nativeSources: "all" } });
  const run = await launched(h, p.id, "untrusted");
  assert.equal(run.executionSlot, "fallback");
  assert.ok(!h.registry.sessionControlEnabled(h.registry.getTask(run.taskId)!.sessionId!, "read"));
  assert.deepEqual(h.notices.map(notice => notice.title), ["Groomer switched to Codex"]);
});

for (const status of ["running", "done"] as const) test(`startup reconciliation of an all-native direct fallback posts one notice only for a live task (${status})`, async () => {
  const h = harness();
  const p = profile(h, { name: "Native", mcp: { nativeSources: "all" } });
  const runId = "interrupted-native-fallback";
  const taskId = "direct-fallback-task";
  const sessionId = "sdk:direct-fallback-task";
  // Simulate a crash after the Codex driver accepted launch, before the run was marked launched.
  assert.deepEqual(store.reserveResidentRun({
    id: runId, profileId: p.id, profileRevision: p.revision, taskId,
    launchRequestId: "direct-fallback", launchInput: residentLaunchInput(REPO, undefined),
    repoSpelling: REPO, persona: null, runInstructions: "", at: 1,
    executionSlot: "fallback", fallbackReason: "Claude Code not signed in",
  }), { reserved: true });
  const { writeRunMcpSnapshot } = await import("../src/server/residents/mcp-store.ts");
  writeRunMcpSnapshot(runId, [], 1);
  upsertSdkSession({
    id: sessionId, agent: "codex", agentSessionId: "native-fallback-conversation", cwd: REPO, taskId,
    model: FALLBACK.model, effort: FALLBACK.effort, permissionMode: "approveForMe",
    status: status === "running" ? "running" : "exited", turnInProgress: false,
  });
  h.registry.upsertTask(mkTask({ id: taskId, kind: "resident", agent: "codex", repoRoot: REPO, sessionId, status }));
  assert.equal(store.getResidentRun(runId)?.run.launchState, "pending");
  assert.deepEqual(h.notices, []);
  await h.residents.stop();
  await h.tasks.stop();

  const restarted = harness();
  const run = store.getResidentRun(runId)?.run;
  assert.ok(run && run.launchState === "launched");
  assert.equal(run.endedAt === null, status === "running");
  const expected = status === "running" ? [{
    title: "Native switched to Codex",
    body: "The resident is using all native MCP sources on Codex. Connectors, tools, logins and access may differ from Claude Code.",
  }] : [];
  assert.deepEqual(restarted.notices, expected);
  restarted.residents.reconcilePendingRuns();
  assert.deepEqual(restarted.notices, expected);
});

for (const failAt of ["repository", "worktree"]) test(`launch-time fallback fails closed at the ${failAt} policy check`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness({ present: true, signedOut: true, blockedUntil: null, calls: 0,
    verifyResidentWorkspace: async (_, input) => failAt === "worktree" && input.cwd === REPO,
  });
  const p = profile(h, { authority: { controlOtherSessions: true }, mcp: { nativeSources: "all" } });
  h.clicks.add("trusted");
  const result = await h.residents.launch(p.id, { requestId: "trusted", repoRoot: REPO }, { mayConsumeControlClick: true });
  assert.ok("result" in result && result.result.state === "failed");
  assert.match(JSON.stringify(result), /Cannot verify the primary sandbox/);
  assert.equal(h.applied.size, 0);
  assert.deepEqual(h.notices, []);
  if (failAt === "repository") {
    assert.ok(h.clicks.has("trusted"));
    assert.equal(h.registry.listTasks().length, 0);
  }
});

test("launch-time fallback refuses missing or signed-out primaries without an applied policy", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const p = profile(h, { authority: { controlOtherSessions: true } });
  for (const requestId of ["missing", "signed-out"]) {
    h.probe.present = requestId !== "missing";
    h.probe.signedOut = requestId === "signed-out";
    h.clicks.add(requestId);
    const result = await h.residents.launch(p.id, { requestId, repoRoot: null }, { mayConsumeControlClick: true });
    assert.ok(!result.ok && "error" in result);
    assert.match(result.error, /Claude Code.*cannot verify.*workspace.*network.*review/i);
    assert.match(result.error, /install or sign in/i);
    assert.ok(h.clicks.has(requestId));
    assert.equal(store.residentRunIdentityByRequest(requestId), null);
    assert.equal(h.registry.listTasks().length, 0);
  }

  h.probe.signedOut = false;
  const primary = await launched(h, p.id, "req-available");
  assert.equal(primary.executionSlot, "primary");
  assert.equal(residentRunSummary(primary)?.fallback, null);
});

test("launch-time fallback refuses an interrupted unverified dispatch at the SDK boundary", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const run = await launched(h, profile(h).id, "interrupted");
  openDb().prepare("UPDATE resident_runs SET execution_slot = 'fallback', launch_state = 'pending' WHERE id = ?").run(run.id);
  await assert.rejects(residentWorkspaceForTask("codex", run.taskId, "approveForMe"), /Cannot verify the primary sandbox/);
  openDb().prepare("UPDATE resident_runs SET launch_state = 'launched' WHERE id = ?").run(run.id);
  assert.equal(await residentWorkspaceForTask("codex", run.taskId, "approveForMe"), true, "preserve existing session restore");
});

test("with the flag off, or no harness-unavailable trigger, a stored fallback is ignored at launch", async (t) => {
  const probe = { present: false, signedOut: false, blockedUntil: null, calls: 0 };
  assert.deepEqual(await residentLaunchExecution(settings(), availability(probe), false), { slot: "primary", reason: null });
  assert.deepEqual(
    await residentLaunchExecution(settings({ fallback: { ...FALLBACK, triggers: ["provider-exhausted"] } }), availability(probe), true),
    { slot: "primary", reason: null },
  );
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, false);
  const h = harness(probe);
  const run = await launched(h, profile(h).id, "req-off");
  assert.equal(run.executionSlot, "primary");
  assert.equal(h.registry.getTask(run.taskId)!.agent, "claude");
});

test("an exhausted turn moves the run to its fallback once, completes the replaced task and re-sends the unanswered message once", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, submitted, completed } = fallbackFor(h, view);
  const p = profile(h);
  const run = await launched(h, p.id, "req-primary");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;

  // An answered message is not re-sent; the one the exhausted turn never answered is.
  view.deliverHuman(sessionId, "answered already");
  view.endTurn(sessionId, null);
  view.deliverHuman(sessionId, "triage the backlog");
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your usage limit" });

  const moved = await until(() => store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), "the fallback run");
  const next = await until(() => {
    const stored = store.getResidentRun(moved.id)?.run;
    return stored?.launchState === "launched" ? stored : null;
  }, "the fallback run to launch");
  assert.equal(next.executionSlot, "fallback");
  assert.equal(next.fallbackReason, "Claude Code usage limit");
  assert.equal(next.profileRevision, run.profileRevision, "the same revision, on its fallback");
  assert.equal(typeof next.usageExhaustedAt, "number", "the fallback run keeps when the primary ran out");
  assert.equal(run.usageExhaustedAt, null);
  h.probe.exhaustedAt = [];
  await fallback.primaryAvailableAgain(next);
  assert.deepEqual(h.probe.exhaustedAt, [next.usageExhaustedAt], "its return asks about the window that limit used up");
  const old = store.getResidentRun(run.id)!.run;
  assert.notEqual(old.endedAt, null, "the replaced run ended");
  assert.equal(old.pauseReason, RESIDENT_FALLBACK_PAUSE_REASON);
  await until(() => submitted.length > 0, "the re-sent message");
  assert.deepEqual(submitted, [{ sessionId: h.registry.getTask(next.taskId)!.sessionId!, text: "triage the backlog" }]);
  await until(() => completed.length > 0, "the replaced task to complete");
  assert.deepEqual(completed, [{ taskId: run.taskId, outcome: "Moved to its fallback: Claude Code usage limit." }]);

  // A replay - a second exhausted turn, or the same call again - answers with the same run.
  view.endTurn(sessionId, { kind: "exhausted", message: "again" });
  const replay = await fallback.relaunchOnFallback(run.id, "Claude Code usage limit", "triage the backlog");
  assert.equal("result" in replay && replay.result.run.id, next.id);
  await delay(30);
  assert.equal(submitted.length, 1, "the message is sent again once");
  assert.equal((openDb().prepare("SELECT COUNT(*) AS n FROM resident_runs").get() as { n: number }).n, 2);
  // A fallback run does not fall back again.
  const chained = await fallback.relaunchOnFallback(next.id, "Codex usage limit");
  assert.equal("refused" in chained && chained.refused, "A run on its fallback does not fall back again.");
});

test("a live schedule follows a resident moving to its fallback and back to its primary", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: RESIDENT_LOOP_SETTINGS_FLAG_ID, enabled: true }).ok);
  const h = harness();
  const { fallback } = fallbackFor(h, sessionsView(h));
  const p = profile(h, { loop: { enabled: true } });
  const primary = await launched(h, p.id, "move-live-schedule");
  const schedule = { enabled: true, days: [1, 3, 5], start: "08:00", end: "17:00", timeZone: "UTC" };
  const delaySeconds = 14_400;
  const saved = h.residents.updateLoopSchedule(p.id, p.revision, { schedule, delaySeconds });
  assert.ok(saved.ok);
  assert.deepEqual(store.getResidentRun(primary.id)?.run.settings.schedule, schedule);
  assert.notEqual(primary.profileRevision, saved.profile.revision);

  const moved = await fallback.relaunchOnFallback(primary.id, "Claude Code usage limit");
  assert.ok(moved.ok && moved.result.state === "launched", JSON.stringify(moved));
  const replacement = store.getResidentRun(moved.result.run.id)!.run;
  assert.equal(replacement.executionSlot, "fallback");
  assert.equal(replacement.profileRevision, primary.profileRevision);
  assert.deepEqual(replacement.settings.schedule, schedule);
  assert.equal(replacement.settings.loop.delaySeconds, delaySeconds);
  assert.notEqual(store.getResidentRun(primary.id)?.run.endedAt, null);

  const returned = await fallback.relaunchOnPrimary(replacement.id);
  assert.ok(returned.ok && returned.result.state === "launched", JSON.stringify(returned));
  const restored = store.getResidentRun(returned.result.run.id)!.run;
  assert.equal(restored.executionSlot, "primary");
  assert.equal(restored.profileRevision, primary.profileRevision);
  assert.deepEqual(restored.settings.schedule, schedule);
  assert.equal(restored.settings.loop.delaySeconds, delaySeconds);
  assert.notEqual(store.getResidentRun(replacement.id)?.run.endedAt, null);
  const completedAt = Date.now();
  assert.ok(loopStore.completeResidentGeneration(restored.id, 1, completedAt));
  assert.equal(store.getResidentRun(restored.id)?.run.nextWakeAt, completedAt + delaySeconds * 1000);
});

test("a move whose target cannot start is refused before it ends the run it would replace", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, submitted, completed } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "req-no-codex");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  h.probe.missing = new Set(["codex"]);

  const refused = await fallback.relaunchOnFallback(run.id, "Claude Code usage limit", "triage the backlog", Date.now());
  assert.equal("refused" in refused && refused.refused, "It cannot start on its fallback: Codex not installed");
  // The exhausted-turn path takes the same refusal.
  view.deliverHuman(sessionId, "triage the backlog");
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your limit" });
  await delay(50);

  const kept = store.getResidentRun(run.id)!.run;
  assert.equal(kept.endedAt, null, "the run is still the resident's");
  assert.equal(kept.pauseReason, null, "and still wakes");
  assert.equal(store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), null, "nothing was reserved");
  assert.equal((openDb().prepare("SELECT COUNT(*) AS n FROM resident_runs").get() as { n: number }).n, 1);
  assert.deepEqual({ submitted, completed }, { submitted: [], completed: [] });

  // Once the fallback is installed, the same move goes through.
  h.probe.missing = undefined;
  const moved = await fallback.relaunchOnFallback(run.id, "Claude Code usage limit");
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.notEqual(store.getResidentRun(run.id)!.run.endedAt, null);
});

for (const direction of ["fallback", "return"]) {
  for (const cap of ["iteration", "spend", "below"]) test(`legacy reservation on ${direction} restart counts once toward the chain's limits: ${cap}`, async t => {
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    const h = harness();
    const view = sessionsView(h);
    const first = fallbackFor(h, view);
    const limit = (cap === "iteration" ? 2 : 4) + (direction === "return" ? 1 : 0);
    const p = profile(h, {
      authority: { inspectOtherSessions: true },
      loop: { enabled: true, iterationCap: limit, spendCapUsd: 1 },
    });
    h.clicks.add("original");
    const start = await h.residents.launch(p.id, { requestId: "original", repoRoot: REPO }, { mayConsumeControlClick: true });
    assert.ok(start.ok && start.result.state === "launched");
    const source = direction === "fallback" ? start.result.run : await moveToFallback(h, start.result.run.id);
    const earlier = direction === "fallback" ? [] : [start.result.run.id];
    const from = h.registry.getTask(source.taskId)!.sessionId!;
    const launch = h.residents.launch.bind(h.residents);
    h.residents.launch = async (...args) => {
      const result = await launch(...args);
      view.overrides.set(from, { openQuestions: 1 });
      return result;
    };
    const attempt = direction === "fallback" ? await first.fallback.relaunchOnFallback(source.id, "limit")
      : await first.fallback.relaunchOnPrimary(source.id);
    assert.ok(attempt.ok && attempt.result.state === "launched");
    const target = attempt.result.run;
    const key = noteKeyFor(h.registry.getSession(from)!);
    createPendingTurn({ id: `held-${source.id}`, noteKey: key, text: "pending input", now: Date.now() });
    await first.fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();
    assert.equal(store.getResidentRun(source.id)?.run.pauseReason,
      direction === "fallback" ? RESIDENT_FALLBACK_PAUSE_REASON : RESIDENT_RETURN_PAUSE_REASON);
    // Upgrading adds a nullable handoff to the existing keyed reservation.
    openDb().prepare("UPDATE resident_runs SET handoff = NULL WHERE id = ?").run(target.id);
    const restored = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
    restoreSession(restored, source.taskId);
    const to = restoreSession(restored, target.taskId);
    restored.residents.watchRestoredGrants();
    const spend = (cost: number) => openDb().prepare(`INSERT INTO usage_ledger
      (note_key, session_id, agent, model_id, window_end_ns, ts, spend_kind, cost_usd, cost_known)
      VALUES (?, ?, ?, '', ?, ?, 'session', ?, 1)`).run(to, to, target.settings.execution.agent, `${to}-${cost}`, Date.now(), cost);
    spend(cap === "spend" ? 1 : 0.6);
    const refusal = loopStore.residentGuardrail(source, Date.now());
    if (cap === "below") assert.equal(refusal, null);
    else assert.match(refusal ?? "", cap === "iteration" ? /^Iteration guardrail/ : /^Spend guardrail/);
    const members = (run: typeof source) => loopStore.residentGuardrailRuns(run, 0).map(member => member.id);
    assert.deepEqual(members(source), [source.id, ...earlier, target.id]);
    assert.deepEqual(members(target), [target.id, source.id, ...earlier]);
    let resumes = 0;
    for (let restart = 0; restart < 2; restart++) {
      const recovery = fallbackFor(restored, sessionsView(restored), true, { resume: id => {
        resumes++;
        assert.equal(id, source.id);
        if (refusal) throw new Error(refusal);
        loopStore.resumeResident(id, false, null, Date.now());
      } });
      await recovery.fallback.stop();
      assert.equal(resumes, 1);
      assert.equal(store.getResidentRun(source.id)?.run.pauseReason, refusal);
      assert.equal(store.residentMove(target.id), null);
      for (const run of [source, target]) {
        assert.equal(store.getResidentRun(run.id)?.run.endedAt, null);
        assert.equal(restored.registry.getTask(run.taskId)?.status, "running");
      }
      assert.ok(restored.registry.sessionControlEnabled(from, "read"));
      assert.equal(restored.registry.sessionControlEnabled(from, "control"), false);
      assert.equal(restored.registry.sessionControlEnabled(to, "read"), false);
      assert.deepEqual(listPendingTurns(key).map(row => row.text), ["pending input"]);
      assert.deepEqual(recovery.completed, []);
      assert.deepEqual(recovery.submitted, []);
    }
    if (refusal) return;

    const resumed = sessionsView(restored);
    const active = fallbackFor(restored, resumed);
    const replay = () => direction === "fallback" ? active.fallback.relaunchOnFallback(source.id, "limit")
      : active.fallback.relaunchOnPrimary(source.id);
    const legacy = await replay();
    assert.ok("refused" in legacy && /Unverified/.test(legacy.refused));
    const db = await import("../src/server/db.ts");
    const claim = db.claimNextPendingTurn(key, Date.now())!;
    assert.equal(db.retireDeliveredPendingTurnKey(claim.id, claim.revision, Date.now(), null, from), key);
    resumed.deliverHuman(from, "pending input");
    if (direction === "return") {
      restored.probe.blockedUntil = null;
      restored.residents.sessionControlRevoked(from);
      restored.registry.setSessionControlEnabled(from, false);
    }
    assert.notEqual(store.residentMoveAttempt(source.id, target.executionSlot, true), target.launchRequestId);
    resumed.endTurn(from, { kind: "exhausted", message: "limit" });
    if (direction === "return") {
      await Promise.all([active.fallback.returnCheck(source.id), active.fallback.returnCheck(source.id)]);
    } else resumed.endTurn(from, { kind: "exhausted", message: "limit" });
    await until(() => active.submitted.length, "fresh handoff after legacy recovery");
    const moved = await replay();
    assert.ok(moved.ok && moved.result.state === "launched");
    const fresh = moved.result.run;
    const destination = restored.registry.getTask(fresh.taskId)!.sessionId!;
    assert.equal(openDb().prepare("SELECT COUNT(*) AS n FROM resident_runs").get()?.n, 3 + earlier.length);
    assert.notEqual(fresh.id, target.id);
    assert.deepEqual(members(fresh), [fresh.id, source.id, ...earlier, target.id]);
    assert.equal(loopStore.residentGuardrail(fresh, Date.now()), null);
    spend(0.5);
    assert.match(loopStore.residentGuardrail(fresh, Date.now()) ?? "", /^Spend guardrail/);
    const sourceEnd = store.getResidentRun(source.id)!.run.endedAt!;
    assert.deepEqual(loopStore.residentGuardrailRuns(fresh, sourceEnd).map(member => member.id), [fresh.id, target.id]);
    assert.equal(store.residentMove(fresh.id)?.sourceId, source.id);
    assert.equal(store.residentRunIdentityByRequest(target.launchRequestId)?.id, target.id);
    assert.equal(store.residentMove(target.id), null);
    assert.equal(restored.registry.getTask(target.taskId)?.status, "running");
    assert.equal(restored.registry.sessionControlEnabled(to, "read"), false);
    assert.equal(restored.registry.sessionControlEnabled(destination, "read"), direction === "fallback");
    assert.equal(restored.registry.sessionControlEnabled(destination, "control"), false);
    assert.deepEqual(active.submitted, [{ sessionId: destination, text: "pending input" }]);
    assert.deepEqual(active.completed.map(row => row.taskId), [source.taskId]);
    restored.registry.applyDiscovery([]);
    await restored.tasks.sweepMissionSessionClosures();
    assert.deepEqual(restored.stopped, [from]);
    restored.residents.endRun(target.id);
    assert.deepEqual(members(fresh), [fresh.id, source.id, ...earlier, target.id]);
    assert.match(loopStore.residentGuardrail(fresh, Date.now()) ?? "", /^Spend guardrail/);
    assert.equal(loopStore.residentGuardrail(fresh, Date.now() + loopStore.RESIDENT_DAY_MS + 1), null);
  });
}

for (const changed of [false, true]) test(changed
  ? "restart before reservation never restores the source message to a different episode"
  : "restart before reservation restores the paused source and hands its message off exactly once", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const first = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "before-reservation");
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  h.residents.launch = async () => {
    await blocked;
    return { ok: false, status: 409, code: "conflict", error: "daemon stopped" };
  };
  view.deliverHuman(from, "original request");
  view.endTurn(from, { kind: "exhausted", message: "limit" });
  // The availability probe has not even returned.
  assert.equal(store.returnedResidentMessage(run.id)?.message, "original request");
  await until(() => store.getResidentRun(run.id)?.run.pauseReason === RESIDENT_FALLBACK_PAUSE_REASON, "pause before reservation");
  assert.equal(store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), null);
  const draining = first.fallback.stop();
  await h.residents.stop();
  await h.tasks.stop();
  const restored = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
  restoreSession(restored, run.taskId);
  if (changed) openDb().prepare("UPDATE session_work_episodes SET episode_id = ? WHERE session_id = ?").run("replacement-episode", from);
  const resumed = sessionsView(restored);
  const second = fallbackFor(restored, resumed);
  release();
  await draining;
  assert.equal(store.getResidentRun(run.id)?.run.pauseReason, null);
  assert.deepEqual(second.submitted, []);
  const state = second.fallback as unknown as { unanswered: Map<string, string> };
  assert.equal(state.unanswered.get(from), changed ? undefined : "original request");
  if (changed) return;
  resumed.endTurn(from, { kind: "exhausted", message: "limit again" });
  await until(() => second.submitted.length, "recovered handoff");
  const target = store.residentRunIdentityByRequest(residentFallbackRequestId(run.id))!;
  assert.deepEqual(second.submitted, [{ sessionId: restored.registry.getTask(target.taskId)!.sessionId, text: "original request" }]);
  assert.equal(store.returnedResidentMessage(run.id), null);
  assert.equal(store.residentMove(target.id)?.message, undefined);
});

test("new input after pause prevents a stale message from entering the fallback reservation", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, submitted } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "new-before-reservation");
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  const start = h.residents.launch.bind(h.residents);
  h.residents.launch = async (...args) => {
    assert.equal(store.getResidentRun(run.id)?.run.pauseReason, RESIDENT_FALLBACK_PAUSE_REASON);
    view.deliverHuman(from, "updated request");
    return start(...args);
  };
  const result = await fallback.relaunchOnFallback(run.id, "limit", "stale request");
  assert.ok("error" in result && result.error.includes("message changed before replacement reservation"));
  assert.equal(store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), null);
  assert.equal(store.returnedResidentMessage(run.id), null);
  assert.equal(store.getResidentRun(run.id)?.run.pauseReason, null);
  assert.equal((fallback as unknown as { unanswered: Map<string, string> }).unanswered.get(from), "updated request");
  assert.deepEqual(submitted, []);
});

test("a failed fallback replays without dispatch and a later exhaustion after restart retries once", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, submitted, completed } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "req-dispatch-fails");
  h.refuseDispatch.add("codex");

  const outcome = await fallback.relaunchOnFallback(run.id, "Claude Code usage limit", "triage the backlog", Date.now());
  assert.equal("result" in outcome && outcome.result.state, "failed", JSON.stringify(outcome));
  const kept = await until(() => {
    const stored = store.getResidentRun(run.id)?.run;
    return stored?.pauseReason === null ? stored : null;
  }, "the replaced run to resume");
  assert.equal(kept.endedAt, null, "the run is still the resident's");
  assert.notEqual(kept.loopState, "paused");
  assert.equal(h.registry.getTask(run.taskId)!.status, "running", "its task stays open");
  assert.deepEqual({ submitted, completed }, { submitted: [], completed: [] });
  // A replay of the failed move settles the same way and leaves the run running.
  const replay = await fallback.relaunchOnFallback(run.id, "Claude Code usage limit");
  assert.equal("result" in replay && replay.result.state, "failed");
  assert.equal(store.getResidentRun(run.id)!.run.endedAt, null);
  const reservation = store.residentRunIdentityByRequest(residentFallbackRequestId(run.id))!;
  assert.equal(store.residentMove(reservation.id)?.message, undefined);
  assert.equal(store.returnedResidentMessage(run.id)?.message, "triage the backlog");
  await fallback.stop();
  await h.residents.stop();
  await h.tasks.stop();

  const restored = harness();
  const from = restoreSession(restored, run.taskId);
  const resumed = sessionsView(restored);
  const second = fallbackFor(restored, resumed);
  const state = second.fallback as unknown as { unanswered: Map<string, string> };
  assert.deepEqual([...state.unanswered], [[from, "triage the backlog"]]);
  assert.deepEqual(second.submitted, [], "startup does not retry a settled failure");
  resumed.endTurn(from, { kind: "exhausted", message: "limit again" });
  const retry = await second.fallback.relaunchOnFallback(run.id, "limit");
  assert.ok(retry.ok && retry.result.state === "launched");
  const next = retry.result.run;
  assert.notEqual(next.id, reservation.id);
  assert.equal(store.residentRunIdentityByRequest(residentFallbackRequestId(run.id))?.id, reservation.id);
  assert.deepEqual(second.submitted, [{ sessionId: `sdk:${next.taskId}`, text: "triage the backlog" }]);
  assert.equal(second.completed.length, 1);
  assert.deepEqual(loopStore.residentGuardrailRuns(next, 0).map(r => r.id), [next.id, run.id]);
  assert.equal(store.returnedResidentMessage(run.id), null);
  await second.fallback.stop();
  const third = fallbackFor(restored, sessionsView(restored));
  assert.equal((third.fallback as unknown as typeof state).unanswered.size, 0);
  assert.deepEqual(third.submitted, []);
});

test("a return whose launch fails resumes the fallback run, and the wake goes ahead on it", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const run = await onFallback(h, { name: "Return fails" });
  h.refuseDispatch.add("claude");
  assert.equal(await fallback.returnAtWake(run), false, "the wake is not reported as handled");
  const kept = await until(() => {
    const stored = store.getResidentRun(run.id)?.run;
    return stored?.pauseReason === null ? stored : null;
  }, "the fallback run to resume");
  assert.equal(kept.endedAt, null);
  assert.equal(kept.executionSlot, "fallback");
});

test("only a resident session's unanswered message is kept, and it is dropped when the session leaves", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, submitted } = fallbackFor(h, view);
  const unanswered = (fallback as unknown as { unanswered: Map<string, string> }).unanswered;
  view.deliverHuman("terminal-session", "not a resident");
  assert.equal(unanswered.size, 0, "a session that is not a resident's keeps nothing");

  const run = await launched(h, profile(h).id, "req-session-leaves");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  view.deliverHuman(sessionId, "triage the backlog");
  assert.deepEqual([...unanswered], [[sessionId, "triage the backlog"]]);
  view.removeSession(sessionId);
  assert.equal(unanswered.size, 0, "dropped with its session");
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your limit" });
  await until(() => store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), "the move");
  await delay(50);
  assert.deepEqual(submitted, [], "nothing is re-sent for a session that left");
});

test("a message whose delivery is recorded after its exhausted turn ended is re-sent to the fallback run", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { submitted } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "req-late-delivery");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  view.sending(sessionId, "triage the backlog");
  // The quick turn ends before the driver's send resolved, so no message is known yet.
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your limit" });
  view.overrides.delete(sessionId);
  view.deliverHuman(sessionId, "triage the backlog");
  const moved = await until(() => store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), "the move");
  const next = await until(() => {
    const stored = store.getResidentRun(moved.id)?.run;
    return stored?.launchState === "launched" ? stored : null;
  }, "the fallback run to launch");
  await until(() => submitted.length > 0, "the late message's re-send");
  await delay(30);
  assert.deepEqual(submitted, [{ sessionId: h.registry.getTask(next.taskId)!.sessionId!, text: "triage the backlog" }], "sent once, to the new run");
});

test("a return is refused, and the run left running, when it takes a turn during the availability check", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const run = await onFallback(h, { name: "Busy during probe" });
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  let checks = 0;
  // Idle when the wake asks, busy by the time the move asks again after its probe.
  const stillIdle = () => { checks += 1; return checks === 1; };
  assert.equal(await fallback.returnAtWake(run, stillIdle), false);
  assert.equal(store.residentRunIdentityByRequest(`resident-return:${run.id}`), null, "nothing reserved");
  const kept = store.getResidentRun(run.id)!.run;
  assert.equal(kept.endedAt, null);
  assert.equal(kept.pauseReason, null, "not paused");
  // The same holds when the session itself turns busy.
  view.overrides.set(sessionId, { state: "working" });
  const refused = await fallback.relaunchOnPrimary(run.id);
  assert.equal("refused" in refused && refused.refused, "The run took a turn while its return was checked.");
  assert.equal(store.getResidentRun(run.id)!.run.pauseReason, null);
});

test("an armed return check whose return is refused arms the next check", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const run = await onFallback(h, { name: "Refused return", loop: { enabled: false } });
  // The launch path refuses the return after the primary reads as available again.
  h.residents.launchProblem = () => "refused for this test";
  const { fallback } = fallbackFor(h, view);
  const internals = fallback as unknown as { returnTimers: Map<string, NodeJS.Timeout>; disarmReturnCheck(id: string): void };
  await until(() => internals.returnTimers.has(run.id), "the check the daemon-start refusal armed");
  internals.disarmReturnCheck(run.id);
  await fallback.returnCheck(run.id);
  assert.equal(store.residentRunIdentityByRequest(`resident-return:${run.id}`), null, "the return was refused");
  assert.equal(store.getResidentRun(run.id)!.run.endedAt, null);
  await until(() => internals.returnTimers.has(run.id), "the next check, armed after the refusal");
});

test("a late message whose move did not launch stays the run's ordinary unanswered message", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const internals = fallback as unknown as { unanswered: Map<string, string>; exhaustedBeforeDelivery: Map<string, unknown> };
  const run = await launched(h, profile(h).id, "req-late-refused");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  h.probe.missing = new Set(["codex"]);
  // A quick turn ends before delivery and its move is refused.
  view.sending(sessionId, "triage the backlog");
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your limit" });
  assert.ok(internals.exhaustedBeforeDelivery.has(sessionId));
  await until(() => !internals.exhaustedBeforeDelivery.has(sessionId), "the refused move to clear the late marker");
  view.overrides.delete(sessionId);
  view.deliverHuman(sessionId, "triage the backlog");
  assert.equal(internals.unanswered.get(sessionId), "triage the backlog", "an unrelated message stays unanswered");
  // A marker still set when the move fails sends a late message back to the same place.
  view.endTurn(sessionId, null);
  view.sending(sessionId, "and the inbox");
  view.endTurn(sessionId, { kind: "exhausted", message: "limit" });
  assert.ok(internals.exhaustedBeforeDelivery.has(sessionId));
  view.overrides.delete(sessionId);
  view.deliverHuman(sessionId, "and the inbox");
  await until(() => internals.unanswered.get(sessionId), "the late message back among the unanswered");
  assert.equal(internals.unanswered.get(sessionId), "and the inbox");
});

test("a return check on a fallback run at its cap does not return it, and arms the next check", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const run = await onFallback(h, { name: "Capped return", loop: { enabled: true, iterationCap: 2, delaySeconds: 300 } });
  openDb().prepare("UPDATE resident_runs SET next_wake_at = NULL WHERE id = ?").run(run.id);
  loopStore.claimResidentWake(run.id, "loop", 0, Date.now());
  assert.match(loopStore.residentGuardrail(store.getResidentRun(run.id)!.run, Date.now()) ?? "", /Iteration guardrail/);
  const { fallback } = fallbackFor(h, view);
  const internals = fallback as unknown as { returnTimers: Map<string, NodeJS.Timeout>; disarmReturnCheck(id: string): void };
  internals.disarmReturnCheck(run.id);
  await fallback.returnCheck(run.id);
  assert.equal(store.residentRunIdentityByRequest(`resident-return:${run.id}`), null, "a capped chain does not return");
  await until(() => internals.returnTimers.has(run.id), "the next check");
});

test("a refused move restores the message it held back, unless a newer one arrived first", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const unanswered = (fallback as unknown as { unanswered: Map<string, string> }).unanswered;
  const run = await launched(h, profile(h).id, "req-restore");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  h.probe.missing = new Set(["codex"]);
  view.deliverHuman(sessionId, "triage the backlog");
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your limit" });
  await until(() => unanswered.get(sessionId), "the held-back message restored after the refusal");
  assert.equal(unanswered.get(sessionId), "triage the backlog");

  // A newer message delivered while the move is being checked is never overwritten by the
  // older one the refusal would restore.
  view.endTurn(sessionId, { kind: "exhausted", message: "again" });
  view.deliverHuman(sessionId, "newer message");
  await delay(50);
  assert.equal(unanswered.get(sessionId), "newer message", "the newer message stays");
});

test("a launch that throws while moving resumes the run and restores its message", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const unanswered = (fallback as unknown as { unanswered: Map<string, string> }).unanswered;
  const run = await launched(h, profile(h).id, "req-launch-throws");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  const launch = h.residents.launch.bind(h.residents);
  h.residents.launch = async () => { throw new Error("the store is unavailable"); };
  view.deliverHuman(sessionId, "triage the backlog");
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your limit" });
  const kept = await until(() => {
    const stored = store.getResidentRun(run.id)?.run;
    return stored?.pauseReason === null && unanswered.has(sessionId) ? stored : null;
  }, "the run resumed with its message restored");
  assert.equal(kept.endedAt, null);
  assert.equal(unanswered.get(sessionId), "triage the backlog");
  assert.equal(store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), null);
  h.residents.launch = launch;
});

test("a rejected fallback attempt shows safe daemon log guidance on the surviving primary and retries the unanswered request once", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { submitted, completed } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "req-attempt-rejected");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  const exhausted = { kind: "exhausted", message: "weekly limit" } as const;
  const log = t.mock.method(console, "error", () => {});
  // Reject the move itself before launch can turn an exception into a failed outcome.
  const rejection = new Error("private handoff details");
  t.mock.method(h.residents, "refreshMovePermissions", async () => { throw rejection; }, { times: 1 });
  view.deliverHuman(sessionId, "triage the backlog");
  view.endTurn(sessionId, exhausted);

  const primary = await until(() => h.registry.listResidentRuns().find(row => row.id === run.id && row.fallbackProblem),
    "the rejected attempt to warn the live primary");
  assert.equal(primary.fallbackProblem, "The handoff failed. Check the daemon log before retrying.");
  assert.doesNotMatch(JSON.stringify(primary), /private handoff details/);
  assert.ok(log.mock.calls.some(call => call.arguments.join(" ").includes(rejection.message)));
  assert.equal(store.getResidentRun(run.id)!.run.endedAt, null);
  assert.equal(store.returnedResidentMessage(run.id)?.message, "triage the backlog");
  assert.deepEqual({ submitted, completed }, { submitted: [], completed: [] });

  view.endTurn(sessionId, exhausted);
  await until(() => submitted.length, "the saved request after retry without a new delivery");
  assert.deepEqual(submitted.map(row => row.text), ["triage the backlog"]);
  assert.equal(completed.length, 1);
});

test("a move whose pending launch later fails restores the held-back message", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const unanswered = (fallback as unknown as { unanswered: Map<string, string> }).unanswered;
  const run = await launched(h, profile(h).id, "req-pending-fails");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  assert.ok(h.registry.setSessionControlEnabled(sessionId, true, "read"));
  // The launch answers pending, then settles as failed.
  let settle: () => void = () => {};
  const settledLater = new Promise<void>((resolve) => { settle = resolve; });
  const launch = h.residents.launch.bind(h.residents);
  h.refuseDispatch.add("codex");
  h.residents.launch = async (...args: Parameters<typeof launch>) => {
    const outcome = await launch(...args);
    return "result" in outcome ? { ok: true, status: 202, result: { state: "pending", run: { ...outcome.result.run, launchState: "pending" }, accepted: true } } : outcome;
  };
  const settledLaunch = h.residents.settledLaunch.bind(h.residents);
  h.residents.settledLaunch = async (id) => { await settledLater; return settledLaunch(id); };
  view.deliverHuman(sessionId, "triage the backlog");
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your limit" });
  await until(() => store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), "the move's reservation");
  await delay(30);
  assert.equal(unanswered.has(sessionId), false, "held back while the launch is pending");
  settle();
  await until(() => unanswered.get(sessionId), "the message restored once the launch failed");
  assert.equal(store.returnedResidentMessage(run.id)?.message, "triage the backlog");
  assert.equal(unanswered.get(sessionId), "triage the backlog");
  assert.equal(store.getResidentRun(run.id)!.run.endedAt, null);
  assert.ok(h.registry.sessionControlEnabled(sessionId, "read"));
  const primary = h.registry.listResidentRuns().find(row => row.id === run.id);
  assert.equal(primary?.pauseReason, null);
  assert.equal(primary?.fallbackProblem, "The replacement could not start. Check the failed launch and daemon log before retrying.");
});

test("with the flag off, an exhausted turn ends like any other", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, false);
  const h = harness();
  const view = sessionsView(h);
  fallbackFor(h, view, false);
  const run = await launched(h, profile(h).id, "req-flag-off");
  view.endTurn(h.registry.getTask(run.taskId)!.sessionId!, { kind: "exhausted", message: "limit" });
  await delay(50);
  assert.equal(store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), null);
  assert.equal(store.getResidentRun(run.id)!.run.endedAt, null);
});

/** Seed return tests through a real verified primary, including its opening turn. */
async function moveToFallback(h: Harness, primaryId: string) {
  const { fallback } = fallbackFor(h, sessionsView(h));
  const moved = await fallback.relaunchOnFallback(primaryId, "usage limit");
  assert.ok(moved.ok && moved.result.state === "launched", JSON.stringify(moved));
  await fallback.stop();
  return moved.result.run;
}

async function onFallback(h: Harness, over: Parameters<typeof settings>[0] = {}) {
  const primary = await launched(h, profile(h, over).id, `req-${over.name ?? "fallback"}`);
  return moveToFallback(h, primary.id);
}

test("the primary is available again only once it is present, signed in and its used-up window has reset", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const run = await onFallback(h);
  h.probe.blockedUntil = Date.now() + 60_000;
  assert.equal(await fallback.primaryAvailableAgain(run), false);
  h.probe.blockedUntil = null;
  h.probe.signedOut = true;
  assert.equal(await fallback.primaryAvailableAgain(run), false);
  h.probe.signedOut = false;
  assert.equal(await fallback.primaryAvailableAgain(run), true);
});

for (const path of ["wake", "late delivery", "restart", "intervening wake and restart", "failure", "superseded"]) test(`exhausted fallback preserves its unanswered message on return to primary via ${path}`, async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
  const view = sessionsView(h);
  const first = fallbackFor(h, view);
  const run = await onFallback(h);
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  if (path !== "late delivery") view.deliverHuman(from, "finish the report");
  else view.sending(from, "finish the report");
  view.endTurn(from, { kind: "exhausted", message: "usage limit" });
  if (path === "late delivery") {
    view.overrides.delete(from);
    view.deliverHuman(from, "finish the report");
  }
  assert.equal(store.returnedResidentMessage(run.id)?.message, "finish the report");
  assert.equal(await first.fallback.returnAtWake(run), false);
  assert.deepEqual(first.submitted, []);
  let active = first;
  if (path === "intervening wake and restart") {
    const wake = loopStore.claimResidentWake(run.id, "loop", 0, Date.now())!;
    loopStore.settleResidentClaim(wake, "sent", Date.now());
    view.endTurn(from, null);
    assert.equal(store.returnedResidentMessage(run.id)?.message, "finish the report");
  }
  h.probe.blockedUntil = null;
  if (path === "restart" || path === "intervening wake and restart") {
    await first.fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();
    const restored = harness(h.probe);
    restoreSession(restored, run.taskId);
    active = fallbackFor(restored, sessionsView(restored));
  } else {
    if (path === "failure") h.refuseDispatch.add("claude");
    if (path === "superseded") {
      const start = h.residents.launch.bind(h.residents);
      h.residents.launch = async (...args) => {
        const outcome = await start(...args);
        view.deliverHuman(from, "newer request");
        return outcome;
      };
    }
    assert.equal(await first.fallback.returnAtWake(run), path !== "failure");
  }
  if (path === "failure") {
    assert.equal(store.returnedResidentMessage(run.id)?.message, "finish the report");
    assert.equal(store.getResidentRun(run.id)?.run.pauseReason, null);
    assert.deepEqual(active.submitted, []);
    return;
  }
  await until(() => active.completed.length, "return completion");
  const back = store.residentRunIdentityByRequest(`resident-return:${run.id}`)!;
  assert.ok(store.residentMove(back.id)?.identity);
  await active.fallback.relaunchOnPrimary(run.id);
  assert.deepEqual(active.submitted, path === "superseded" ? [] : [{ sessionId: `sdk:${back.taskId}`, text: "finish the report" }]);
  assert.equal(store.returnedResidentMessage(run.id), null);
  assert.equal(store.residentMove(back.id)?.message, undefined);
  assert.equal(active.completed.length, 1);
});

for (const newer of [false, true]) test(newer
  ? "return outbox preserves newer input accepted on the primary during launch"
  : "return outbox accepts the exhausted fallback turn once across round-trip replay", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const queue = new PendingTurnManager(h.registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async () => assert.fail("leave the queued row available for inspection"),
  }, { idleSettleMs: 60_000 });
  queue.start();
  t.after(() => queue.stop());
  const { fallback, submitted } = fallbackFor(h, view, true, {
    submit: (id, text, join, runId) => queue.submitResidentHandoff(id, text, join, runId),
  });
  const primary = await launched(h, profile(h).id, "round-trip");
  const moved = await fallback.relaunchOnFallback(primary.id, "usage limit");
  assert.ok(moved.ok && moved.result.state === "launched");
  const source = moved.result.run;
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  view.deliverHuman(from, "original request");
  view.endTurn(from, { kind: "exhausted", message: "limit" });
  if (newer) {
    const start = h.residents.launch.bind(h.residents);
    h.residents.launch = async (...args) => {
      const result = await start(...args);
      assert.ok(result.ok && result.result.state === "launched");
      const to = h.registry.getTask(result.result.run.taskId)!.sessionId!;
      assert.ok(queue.submit(to, "newer request", true).ok);
      return result;
    };
  }
  assert.ok(await fallback.returnAtWake(source));
  const back = store.residentRunIdentityByRequest(`resident-return:${source.id}`)!;
  const to = h.registry.getTask(back.taskId)!.sessionId!;
  assert.equal(await residentWorkspaceForTask("codex", source.taskId, "approveForMe"), true);
  assert.equal(await residentWorkspaceForTask("claude", back.taskId, "auto"), true);
  await fallback.relaunchOnPrimary(source.id);
  assert.equal(submitted.length, newer ? 0 : 1);
  assert.deepEqual(listPendingTurns(noteKeyFor(h.registry.getSession(to)!)).map(row => row.text),
    [newer ? "newer request" : "original request"]);
  assert.equal(store.residentMove(back.id)?.message, undefined);
});

for (const path of ["wake", "availability check"]) test(`automatic return reports the permission refusal during the ${path}`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, completed } = fallbackFor(h, view);
  const run = await onFallback(h, { name: "Permission retry", loop: { enabled: path === "wake" } });
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  view.overrides.set(sessionId, { permissionMode: "fullAccess" });
  const errors = t.mock.method(console, "error", () => {});
  if (path === "wake") assert.equal(await fallback.returnAtWake(run), false);
  else await fallback.returnCheck(run.id);
  assert.equal(store.residentRunIdentityByRequest(`resident-return:${run.id}`), null);
  assert.equal(store.getResidentRun(run.id)?.run.pauseReason, null);
  assert.equal(h.registry.getTask(run.taskId)?.status, "running");
  assert.deepEqual(completed, []);
  assert.ok(errors.mock.calls.some(call => {
    const message = call.arguments.join(" ");
    return message.includes(run.settings.identity.name) && message.includes("primary")
      && message.includes("permission mode fullAccess") && message.includes("Enable auto mode on dispatch");
  }), JSON.stringify(errors.mock.calls.map(call => call.arguments)));
  view.overrides.delete(sessionId);
  if (path === "wake") assert.equal(await fallback.returnAtWake(run), true);
  else await fallback.returnCheck(run.id);
  await until(() => completed.length, "return after restoring the compatible permission mode");
});

test("at a scheduled wake, a fallback run returns to its primary only at an idle moment", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, completed } = fallbackFor(h, view);
  const run = await onFallback(h, { name: "Waker", loop: { enabled: true } });
  assert.equal(await fallback.returnAtWake(run, () => false), false, "a message that arrived meanwhile has priority");
  assert.equal(store.getResidentRun(run.id)!.run.endedAt, null);
  assert.equal(await fallback.returnAtWake(run), true);
  const back = await until(() => {
    const identity = store.residentRunIdentityByRequest(`resident-return:${run.id}`);
    const stored = identity && store.getResidentRun(identity.id)?.run;
    return stored?.launchState === "launched" ? stored : null;
  }, "the primary run");
  assert.equal(back.executionSlot, "primary");
  assert.equal(h.registry.getTask(back.taskId)!.agent, "claude");
  await until(() => completed.length > 0, "the fallback task to complete");
});

test("a fallback run with no wake returns at its armed check, and a busy one waits for its next idle moment", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  // On call: no wake will ever come, so the return is armed at the used-up window's reset.
  const run = await onFallback(h, { name: "On call", loop: { enabled: false } });
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  view.overrides.set(sessionId, { state: "working" });
  h.probe.blockedUntil = Date.now() + 80;
  // Blocked at the daemon-start check, then the armed check finds it reset but the run busy.
  setTimeout(() => { h.probe.blockedUntil = null; }, 60).unref();
  fallbackFor(h, view);
  await delay(200);
  assert.equal(store.residentRunIdentityByRequest(`resident-return:${run.id}`), null, "a busy run never returns mid-turn");
  view.overrides.delete(sessionId);
  view.emitSession(sessionId);
  const back = await until(() => store.residentRunIdentityByRequest(`resident-return:${run.id}`), "the return at the next idle moment");
  assert.ok(back);
});

test("the daemon-start check returns an adopted fallback run whose primary is already back", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const run = await onFallback(h, { name: "Adopted", loop: { enabled: true } });
  fallbackFor(h, view);
  assert.ok(await until(() => store.residentRunIdentityByRequest(`resident-return:${run.id}`), "the start-time return"));
});

test("the fallback chip names the model the run is on and why, and is absent on the primary", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ResidentFallbackChip, residentFallbackChipText } = await import("../src/web/residents/ResidentFallbackChip.tsx");
  assert.equal(residentFallbackChipText({ agent: "codex", model: "gpt-5.6-terra", reason: "Claude Code usage limit" }),
    "On fallback: GPT-5.6 Terra, Claude Code usage limit");
  assert.equal(residentFallbackChipText({ agent: "codex", model: null, reason: "Claude Code not installed" }),
    "On fallback: Codex, Claude Code not installed", "no model named: the harness's own default");
  const html = renderToStaticMarkup(createElement(ResidentFallbackChip, { fallback: { agent: "codex", model: "gpt-5.6-terra", reason: "Claude Code usage limit" } }));
  assert.match(html, /class="resident-fallback-chip"[^>]*>On fallback: GPT-5.6 Terra, Claude Code usage limit</);
  assert.equal(renderToStaticMarkup(createElement(ResidentFallbackChip, { fallback: null })), "");
});

test("a move to the fallback keeps the resident's spend and iteration caps: they count both runs", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const p = profile(h, { name: "Capped", loop: { enabled: true, spendCapUsd: 1, iterationCap: 3 } });
  const primary = await launched(h, p.id, "req-capped");
  const now = Date.now();
  const spent = (runTaskId: string, costUsd: number, known = true) => {
    const sessionId = h.registry.getTask(runTaskId)!.sessionId!;
    openDb().prepare(`INSERT INTO usage_ledger (note_key, session_id, agent, model_id, window_end_ns, ts, spend_kind, cost_usd, cost_known)
      VALUES (?, ?, 'claude', '', ?, ?, 'session', ?, ?)`).run(sessionId, sessionId, `${sessionId}-${costUsd}-${known}`, now - 1000, costUsd, known ? 1 : 0);
  };
  const iteration = (runId: string, seq: number) => openDb().prepare(`INSERT INTO resident_iterations (run_id, seq, trigger, delivery, claimed_at)
    VALUES (?, ?, 'loop', 'sent', ?)`).run(runId, seq, now - 2000);
  // Only what this test records counts: the launch's opening claim is set aside.
  openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(primary.id);
  spent(primary.taskId, 0.6);
  iteration(primary.id, 1);
  iteration(primary.id, 2);
  assert.equal(loopStore.residentGuardrail(store.getResidentRun(primary.id)!.run, now), null, "under both caps on the primary");

  const moved = await fallback.relaunchOnFallback(primary.id, "Claude Code usage limit");
  if (!("result" in moved) || !moved.ok) assert.fail(JSON.stringify(moved));
  const onFallback = store.getResidentRun(moved.result.run.id)!.run;
  openDb().prepare("DELETE FROM resident_iterations WHERE run_id = ?").run(onFallback.id);
  assert.deepEqual(loopStore.residentGuardrailRuns(onFallback, now - 86_400_000).map((run) => run.id), [onFallback.id, primary.id]);
  // The fallback's own unpriced usage is left out; its priced usage adds to the primary's.
  spent(onFallback.taskId, 0.2, false);
  assert.equal(loopStore.residentGuardrail(onFallback, now), null, "0.6 of 1 spent, two of three iterations, the unpriced usage left out");
  spent(onFallback.taskId, 0.5);
  assert.match(loopStore.residentGuardrail(onFallback, now) ?? "", /^Spend guardrail reached/, "0.6 on the primary and 0.5 on the fallback reach the cap of 1");
  iteration(onFallback.id, 1);
  assert.match(loopStore.residentGuardrail(onFallback, now) ?? "", /^Iteration guardrail reached/, "two iterations on the primary and one on the fallback reach the cap of three");
});

test("a re-send the new session refuses stays unanswered there, not recorded as sent", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, submitted } = fallbackFor(h, view, true, { submit: () => ({ ok: false, retryable: false, error: "the session is not accepting messages" }) });
  const internals = fallback as unknown as { unanswered: Map<string, string> };
  const run = await launched(h, profile(h).id, "req-resend-refused");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
  view.deliverHuman(sessionId, "triage the backlog");
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your usage limit" });
  const moved = await until(() => store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), "the fallback run");
  const next = await until(() => {
    const stored = store.getResidentRun(moved.id)?.run;
    return stored?.launchState === "launched" ? stored : null;
  }, "the fallback run to launch");
  const nextSession = h.registry.getTask(next.taskId)!.sessionId!;
  await until(() => submitted.length, "the initial refusal");
  assert.equal(submitted.length, 1, "no immediate retry after a non-retryable refusal");
  assert.equal(store.residentMove(next.id)?.message, "triage the backlog");
  assert.equal(store.residentMove(next.id)?.queued, undefined);
  assert.equal(internals.unanswered.has(nextSession), false, "no copy attributed to a turn before delivery");
  const episode = h.registry.workEpisodeForSession(nextSession)?.episodeId;
  view.endTurn(nextSession, null);
  assert.equal(store.residentMove(next.id)?.message, "triage the backlog", "the opening turn did not answer the held message");
  view.deliverHuman(nextSession, "newer operator request");
  assert.equal(h.registry.workEpisodeForSession(nextSession)?.episodeId, episode);
  assert.equal(store.residentMove(next.id)?.message, undefined);
  assert.equal(internals.unanswered.get(nextSession), "newer operator request");
  await fallback.stop();
  h.probe.blockedUntil = Date.now() + 60_000;
  const restarted = fallbackFor(h, sessionsView(h));
  await delay(0);
  assert.deepEqual(restarted.submitted, []);
});

test("new operator input during an outbox retry supersedes the incoming handoff across restart", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
  const view = sessionsView(h);
  const first = fallbackFor(h, view, true, { submit: () => ({ ok: false, retryable: true }) });
  const source = await launched(h, profile(h).id, "retry-superseded");
  const moving = first.fallback.relaunchOnFallback(source.id, "limit", "older request");
  const to = await until(() => first.submitted[0]?.sessionId, "initial refusal");
  const target = store.residentRunIdentityByRequest(residentFallbackRequestId(source.id))!;
  assert.equal(store.residentMove(target.id)?.message, "older request");
  view.deliverHuman(to, "newer request");
  assert.equal(store.holdLateMoveMessage(target.id, "older request"), false);
  await moving;
  assert.equal(first.submitted.length, 1);
  assert.equal((first.fallback as unknown as { unanswered: Map<string, string> }).unanswered.get(to), "newer request");
  await first.fallback.stop();
  await h.residents.stop();
  await h.tasks.stop();
  const restored = harness(h.probe);
  restoreSession(restored, target.taskId);
  const second = fallbackFor(restored, sessionsView(restored));
  await delay(0);
  assert.deepEqual(second.submitted, []);
  assert.equal(store.residentMove(target.id)?.message, undefined);
});

for (const change of ["none", "episode", "conversation", "directory", "session"]) test(change === "none"
  ? "recovery queues the message once for the bound work episode after takeover committed"
  : `recovery retains the message and returns to primary when only the replacement ${change} changed`, async (t) => {
  const changed = change !== "none";
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  // An episode change is simulated by rewriting the work-episode row in place. With
  // `managed-session-completion` on (the default) that would strand the session's managed episode
  // on its old incarnation, which no production path does, so the episode case runs with it off.
  if (change === "episode") overrideFeatureFlag(t, "managed-session-completion", false);
  const h = harness();
  const first = fallbackFor(h, sessionsView(h), true, { submit: () => ({ ok: false, error: "outbox unavailable" }) });
  const source = await launched(h, profile(h).id, "outbox-recovery");
  const result = await first.fallback.relaunchOnFallback(source.id, "limit", "held for this episode");
  assert.ok(result.ok && result.result.state === "launched");
  const target = result.result.run;
  const move = store.residentMove(target.id)!;
  assert.ok(move.settled && move.identity);
  assert.equal(move.message, "held for this episode");
  await first.fallback.stop();
  await h.residents.stop();
  await h.tasks.stop();

  const restored = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
  const conversation = change === "conversation" ? "new-conversation" : move.identity.conversationId;
  const directory = change === "directory" ? "/other-directory" : move.identity.cwd;
  openDb().prepare("UPDATE sdk_sessions SET agent_session_id = ?, cwd = ? WHERE id = ?")
    .run(conversation, directory, move.targetSession!);
  openDb().prepare("UPDATE session_work_episodes SET agent_session_id = ? WHERE session_id = ?")
    .run(conversation, move.targetSession!);
  const rebound = change === "session";
  const destination = rebound ? `sdk:rebound:${target.taskId}` : move.targetSession!;
  if (rebound) {
    const task = restored.registry.getTask(target.taskId)!;
    restored.registry.upsertTask({ ...task, sessionId: null });
    assert.deepEqual(store.reconcileMoveMessage(target.id, undefined), move);
    upsertSdkSession({
      id: destination, agent: task.agent, agentSessionId: conversation, cwd: directory, taskId: task.id,
      model: task.model, effort: task.effort, permissionMode: null, status: "starting", turnInProgress: true,
    });
  }
  const to = restoreSession(restored, target.taskId, conversation, directory, destination);
  assert.equal(to === move.targetSession, !rebound);
  if (change === "episode") {
    openDb().prepare("UPDATE session_work_episodes SET episode_id = ? WHERE session_id = ?").run("new-episode", to);
  }
  const session = restored.registry.getSession(to)!;
  assert.equal(session.agentSessionId === move.identity.conversationId, change !== "conversation");
  assert.equal(session.cwd === move.identity.cwd, change !== "directory");
  assert.equal(session.task?.id, target.taskId);
  assert.equal(restored.registry.workEpisodeForSession(to)?.episodeId === move.identity.episodeId, change !== "episode" && !rebound);
  const submit: FallbackDeps["submit"] = (noteKey, text, joinQueue) => {
    createPendingTurn({ id: `held-turn-${target.id}`, noteKey, text, now: Date.now(), joinQueue });
    return { ok: true };
  };
  // Simulate the episode changing after the live check, before the queue transaction.
  const queueOriginalMessage = () => submit(to, move.message!, () => store.consumeMoveMessage(target.id, move.message!), target.id);
  if (changed) assert.throws(queueOriginalMessage, /destination episode changed/);
  assert.deepEqual(listPendingTurns(to), []);
  const second = fallbackFor(restored, sessionsView(restored), true, { submit });
  await delay(0);
  assert.deepEqual(second.submitted, changed ? [] : [{ sessionId: to, text: move.message }]);
  assert.equal(store.residentMove(target.id)?.message, changed ? move.message : undefined);
  assert.equal((second.fallback as unknown as { unanswered: Map<string, string> }).unanswered.size, 0);
  await second.fallback.stop();
  if (changed) {
    assert.equal(store.residentMove(target.id)?.retained, true);
    restored.probe.blockedUntil = null;
  }
  const third = fallbackFor(restored, sessionsView(restored), true, { submit });
  if (changed) {
    await until(() => third.completed.length, "return to primary despite the retained message");
    const back = store.residentRunIdentityByRequest(`resident-return:${target.id}`)!;
    assert.equal(store.getResidentRun(back.id)?.run.executionSlot, "primary");
    assert.ok(store.getResidentRun(target.id)?.run.endedAt);
    assert.equal(store.residentMove(back.id)?.message, undefined);
    assert.deepEqual(store.residentMove(target.id)?.identity, move.identity);
    assert.equal(store.residentMove(target.id)?.targetSession, move.targetSession);
    assert.equal(store.residentMove(target.id)?.retained, true);
    assert.throws(queueOriginalMessage, /destination episode changed/);
  }
  await delay(0);
  assert.deepEqual(third.submitted, []);
  assert.deepEqual(listPendingTurns(to).map(turn => turn.text), changed ? [] : [move.message]);
  assert.equal(store.residentMove(target.id)?.message, changed ? move.message : undefined);
});

test("a mid-run move to the fallback at the chain's cap is refused before it pauses or ends the run", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, completed } = fallbackFor(h, view);
  const run = await launched(h, profile(h, { name: "Capped move", loop: { enabled: true, iterationCap: 1, delaySeconds: 300 } }).id, "req-capped-move");
  openDb().prepare("UPDATE resident_runs SET next_wake_at = NULL WHERE id = ?").run(run.id);
  loopStore.claimResidentWake(run.id, "loop", 0, Date.now());
  const refused = await fallback.relaunchOnFallback(run.id, "Claude Code usage limit", "triage the backlog", Date.now());
  assert.match("refused" in refused ? refused.refused : "", /^Iteration guardrail reached/);
  const kept = store.getResidentRun(run.id)!.run;
  assert.equal(kept.endedAt, null);
  assert.notEqual(kept.pauseReason, RESIDENT_FALLBACK_PAUSE_REASON);
  assert.equal(store.residentRunIdentityByRequest(residentFallbackRequestId(run.id)), null, "nothing was reserved");
  assert.deepEqual(completed, []);
});

test("a return is refused when the run was paused while its return was checked", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const run = await onFallback(h, { name: "Paused return" });
  loopStore.pauseResident(run.id, "Paused by the operator.");
  const outcome = await fallback.relaunchOnPrimary(run.id);
  assert.equal("refused" in outcome && outcome.refused, "The run was paused while its return was checked.");
  assert.equal(store.residentRunIdentityByRequest(`resident-return:${run.id}`), null);
  assert.equal(store.getResidentRun(run.id)!.run.pauseReason, "Paused by the operator.", "the operator's pause stays");
});

test("a return whose probe finishes after stop began launches nothing", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const run = await onFallback(h, { name: "Stopping return" });
  let stopping: Promise<void> = Promise.resolve();
  fallback.primaryAvailableAgain = async () => { stopping = fallback.stop(); return true; };
  assert.equal(await fallback.returnAtWake(run), false);
  await fallback.returnCheck(run.id);
  await stopping;
  assert.equal(store.residentRunIdentityByRequest(`resident-return:${run.id}`), null, "no return was reserved");
  assert.equal(store.getResidentRun(run.id)!.run.endedAt, null);
});

test("stop waits for a move whose launch answered pending to settle", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "req-stop-drains");
  let settle: () => void = () => {};
  const settledLater = new Promise<void>((resolve) => { settle = resolve; });
  const launch = h.residents.launch.bind(h.residents);
  h.refuseDispatch.add("codex");
  h.residents.launch = async (...args: Parameters<typeof launch>) => {
    const outcome = await launch(...args);
    return "result" in outcome ? { ok: true, status: 202, result: { state: "pending", run: { ...outcome.result.run, launchState: "pending" }, accepted: true } } : outcome;
  };
  const settledLaunch = h.residents.settledLaunch.bind(h.residents);
  h.residents.settledLaunch = async (id) => { await settledLater; return settledLaunch(id); };
  await fallback.relaunchOnFallback(run.id, "Claude Code usage limit", "triage the backlog", Date.now());
  let stopped = false;
  const stopping = fallback.stop().then(() => { stopped = true; });
  await delay(30);
  assert.equal(stopped, false, "stop is still waiting for the settlement");
  settle();
  await stopping;
  assert.equal(store.getResidentRun(run.id)!.run.pauseReason, null, "the settlement resumed the run before stop finished");
  h.residents.launch = launch;
});

test("a move that does not launch, on a run whose resume is refused, keeps the refusal's pause instead of the move's", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const refusal = "Iteration guardrail reached. Resume after 2026-12-12T00:00:00.000Z.";
  const { fallback } = fallbackFor(h, view, true, { resume: () => { throw new Error(refusal); } });
  const run = await launched(h, profile(h).id, "req-resume-refused");
  h.refuseDispatch.add("codex");
  const outcome = await fallback.relaunchOnFallback(run.id, "Claude Code usage limit", "triage the backlog", Date.now());
  assert.equal("result" in outcome && outcome.result.state, "failed", JSON.stringify(outcome));
  const kept = await until(() => {
    const stored = store.getResidentRun(run.id)?.run;
    return stored?.pauseReason === refusal ? stored : null;
  }, "the run paused for the refusal");
  assert.equal(kept.endedAt, null);
  assert.equal(kept.loopState, "paused");
});

for (const kind of ["opening", "request"]) for (const [binding, path] of [
  ...(kind === "request" ? [["unchanged", "restart"]] : []),
  ["residency", "live"], ["residency", "acceptance"], ["residency", "restart"], ["residency", "uncertain"],
  ["conversation", "live"], ["conversation", "restart"], ["conversation", "late SDK"],
  ["session", "live"], ["session", "restart"],
  ["episode", "live"], ["episode", "acceptance"], ["episode", "restart"],
  ["directory", "live"], ["directory", "SDK first"], ["directory", "acceptance"], ["directory", "restart"],
]) test(binding === "unchanged" ? "queued resident request reaches its unchanged episode once after restart"
  : `stale ${kind} releases newer operator input after a changed ${binding} (${path})`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const outbox = new PendingTurnManager(h.registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async () => assert.fail("leave the request queued"),
  }, { idleSettleMs: 60_000 });
  outbox.start();
  t.after(() => outbox.stop());
  const { fallback } = fallbackFor(h, sessionsView(h), true, {
    submit: (id, text, join, runId) => outbox.submitResidentHandoff(id, text, join, runId),
  });
  const source = await launched(h, profile(h).id, "episode-opening");
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  assert.ok(h.registry.setSessionControlEnabled(from, true, "read"));
  const held = kind === "opening" ? "Begin the old episode" : "Answer this request";
  const both = kind === "request" && binding === "residency" && path === "live";
  if (kind === "opening" || both) h.probe.opening = "Begin the old episode";
  const moved = await fallback.relaunchOnFallback(source.id, "limit", kind === "request" ? held : undefined);
  outbox.stop();
  assert.ok(moved.ok && moved.result.state === "launched");
  const run = moved.result.run;
  const move = store.residentMove(run.id)!;
  const original = move.targetSession!;
  const to = binding === "session" ? `sdk:rebound:${run.taskId}` : original;
  const key = move.identity!.conversationId;
  const currentKey = binding === "conversation" ? `new-${key}` : key;
  const directory = binding === "directory" ? "/new-directory" : move.identity!.cwd;
  const change = () => {
    if (binding === "residency") {
      if (path === "restart") {
        // Simulate an older daemon that ended residency without retiring queued work.
        openDb().prepare("UPDATE resident_runs SET ended_at = ?, loop_state = 'ended' WHERE id = ?").run(Date.now(), run.id);
      } else {
        h.residents.endRun(run.id);
        if (path === "acceptance") assert.equal(listPendingTurns(key)[0]?.state, "sending");
      }
    } else if (binding === "conversation") {
      if (path === "live") h.registry.bindLaunchedAgentSession(to, run.settings.execution.agent, currentKey);
      openDb().prepare("UPDATE session_work_episodes SET agent_session_id = ? WHERE session_id = ?").run(currentKey, to);
      if (path !== "late SDK") openDb().prepare("UPDATE sdk_sessions SET agent_session_id = ? WHERE id = ?").run(currentKey, to);
    } else if (binding === "episode") {
      openDb().prepare("UPDATE session_work_episodes SET episode_id = ? WHERE session_id = ?").run(`later-${run.id}`, to);
    } else if (binding === "directory") {
      if (path === "live" || path === "acceptance") h.registry.getSession(to)!.cwd = directory;
      if (path !== "live") openDb().prepare("UPDATE sdk_sessions SET cwd = ? WHERE id = ?").run(directory, to);
    }
  };
  assert.deepEqual(listPendingTurns(key).map(row => row.text), both ? [h.probe.opening, held] : [held]);
  const turnId = listPendingTurns(key)[0]!.id;
  let active = h;
  if (path === "uncertain") {
    const db = await import("../src/server/db.ts");
    assert.ok(db.claimNextPendingTurn(key, Date.now(), listPendingTurns(key)[0]!));
    h.residents.endRun(run.id);
    assert.equal(listPendingTurns(key)[0]?.state, "sending");
  }
  if (path === "restart" || path === "late SDK" || path === "uncertain") {
    if (binding !== "unchanged" && path !== "late SDK") createPendingTurn({ id: `operator-${run.id}`, noteKey: currentKey, text: "newer operator input", now: Date.now(),
      operatorTarget: { sessionId: original, residentTaskId: run.taskId } });
    await fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();
    if (path !== "uncertain") change();
    active = harness();
    if (binding !== "session") restoreSession(active, run.taskId, currentKey, directory);
  }
  const rebind = () => {
    const task = active.registry.getTask(run.taskId)!;
    active.registry.upsertTask({ ...task, sessionId: null });
    if (path === "live") active.registry.applyDriverEvent(original, { kind: "exited", reason: "closed", resumable: true });
    upsertSdkSession({
      id: to, agent: task.agent, agentSessionId: key, cwd: directory, taskId: task.id,
      model: task.model, effort: task.effort, permissionMode: null, status: "starting", turnInProgress: false,
    });
    openDb().prepare("UPDATE session_work_episodes SET session_id = ? WHERE session_id = ?").run(to, original);
    assert.equal(store.retainStaleResidentTurn(turnId, 0, key, { id: to, agentSessionId: currentKey, cwd: directory }), false);
    restoreSession(active, task.id, key, directory, to);
    assert.equal(active.registry.recordedWorkEpisodeForSession(to)?.episodeId, move.identity!.episodeId);
  };
  if (binding === "session" && path === "restart") rebind();
  const delivered: string[] = [];
  const queue = new PendingTurnManager(active.registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async (id, turn, beforeSend) => {
      if (path === "acceptance" && turn.text === held) change();
      const blocker = beforeSend?.();
      if (blocker) throw new Error(blocker);
      assert.equal(id, to);
      delivered.push(turn.text);
      return "started";
    },
  }, { idleSettleMs: 0 });
  queue.start();
  t.after(() => queue.stop());
  if (path === "live" && binding === "conversation") change();
  else if (path === "live" && binding !== "residency") {
    if (binding === "session") rebind();
    change();
    openDb().prepare("UPDATE session_work_episodes SET awaiting_agent_rebind = 1 WHERE session_id = ?").run(to);
    assert.equal(store.retainStaleResidentTurn(turnId, 0, key, { id: to, agentSessionId: currentKey, cwd: directory }), false);
    assert.equal(listPendingTurns(key)[0]?.text, held);
    openDb().prepare("UPDATE session_work_episodes SET awaiting_agent_rebind = 0 WHERE session_id = ?").run(to);
  }
  if (path === "SDK first") change();
  if (path === "uncertain") {
    const pending = listPendingTurns(key)[0]!;
    assert.equal(pending.state, "uncertain");
    assert.equal(pending.text, held);
    assert.ok(queue.retry(to, pending.id, pending.revision));
  } else if (path !== "restart" && path !== "late SDK") assert.ok(queue.submit(to, "newer operator input", true).ok);
  active.registry.applyDriverEvent(to, { kind: "state", state: "idle", activity: null });
  if (binding === "residency" && path === "live") {
    change();
    assert.deepEqual(listPendingTurns(key).map(row => row.text), ["newer operator input"]);
    assert.deepEqual(active.registry.getSession(to)?.pendingTurns.map(row => row.text), ["newer operator input"]);
  }
  if (binding === "directory") {
    assert.equal(active.registry.workEpisodeForSession(to)?.episodeId, move.identity!.episodeId);
    if (path === "live" || path === "SDK first") {
      await delay(30);
      assert.deepEqual(delivered, []);
      assert.equal(listPendingTurns(key).length, 2);
      const live = active.registry.getSession(to)!;
      assert.equal(store.retainStaleResidentTurn(turnId, 0, key, live), false);
      if (path === "SDK first") live.cwd = directory;
      else openDb().prepare("UPDATE sdk_sessions SET cwd = ? WHERE id = ?").run(directory, to);
    }
  }
  if (path === "late SDK") {
    await delay(30);
    assert.equal(listPendingTurns(key)[0]?.text, held);
    assert.equal(store.retainStaleResidentTurn(turnId, 0, key, { id: to, agentSessionId: currentKey, cwd: directory }), false);
    openDb().prepare("UPDATE sdk_sessions SET agent_session_id = ? WHERE id = ?").run(currentKey, to);
    await until(() => !listPendingTurns(key).length, "old outbox recovery without a new session event", 2500);
    assert.ok(queue.submit(to, "newer operator input", true).ok);
  }
  await until(() => !listPendingTurns(key).length && !listPendingTurns(currentKey).length, "verified input to drain", 2500);
  assert.deepEqual(delivered, [binding === "unchanged" ? held : "newer operator input"]);
  assert.deepEqual(active.registry.getSession(to)?.pendingTurns, []);
  assert.equal(active.registry.getTask(run.taskId)?.status, "running");
  assert.equal(store.residentMove(run.id)?.targetSession, original);
  assert.deepEqual(store.residentMove(run.id)?.identity, move.identity);
  if (binding === "residency") {
    assert.ok(store.getResidentRun(run.id)?.run.endedAt);
    assert.equal(store.endResidentRun(run.id, Date.now()), false);
  }
  const saved = store.residentMove(run.id)!;
  if (both) assert.equal(saved.retainedOpening, h.probe.opening);
  if (binding === "unchanged") {
    assert.equal(saved.message, undefined);
    assert.equal(saved.retained, undefined);
  } else if (kind === "opening") assert.equal(saved.retainedOpening, held);
  else {
    assert.equal(saved.message, held);
    assert.equal(saved.retained, true);
    assert.equal(saved.queued, undefined);
  }
});

for (const mode of ["control", "read", "revoked"] as const) test(`scoped opening waits for takeover and starts once with ${mode} access`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const delivered: unknown[] = [];
  const queue = new PendingTurnManager(h.registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async (id, turn, beforeSend) => {
      const blocker = beforeSend?.();
      if (blocker) throw new Error(blocker);
      delivered.push([id, turn.text, h.registry.sessionControlGrant(id)?.scope ?? null]);
      return "started";
    },
  }, { idleSettleMs: 0 });
  queue.start();
  t.after(() => queue.stop());
  const p = profile(h, { authority: { controlOtherSessions: true } });
  if (mode === "control") h.clicks.add("opening");
  const first = await h.residents.launch(p.id, { requestId: "opening", repoRoot: REPO }, { mayConsumeControlClick: true });
  assert.ok(first.ok && first.result.state === "launched");
  let run = first.result.run;
  if (mode !== "control") assert.ok(h.registry.setSessionControlEnabled(h.registry.getTask(run.taskId)!.sessionId!, true, "read"));
  const expected: unknown[] = [];
  for (const slot of ["fallback", "primary"]) {
    const from = h.registry.getTask(run.taskId)!.sessionId!;
    h.probe.opening = `Begin the pinned task on ${slot}`;
    view.overrides.set(from, { openQuestions: 1 });
    const move = () => slot === "fallback" ? fallback.relaunchOnFallback(run.id, "limit") : fallback.relaunchOnPrimary(run.id);
    const result = await move();
    assert.ok(result.ok && result.result.state === "launched");
    const next = result.result.run;
    const to = h.registry.getTask(next.taskId)!.sessionId!;
    assert.ok(store.residentOpeningHeld(next.taskId));
    h.registry.applyDriverEvent(to, { kind: "bound", agentSessionId: `native-${next.taskId}`, transcriptPath: null, modelId: null, pid: null });
    assert.deepEqual(listPendingTurns(`native-${next.taskId}`), []);
    assert.equal(h.registry.sessionControlEnabled(from, "read"), true);
    assert.equal(h.registry.sessionControlEnabled(to, "read"), false);
    if (mode === "revoked") {
      h.residents.sessionControlRevoked(from);
      h.registry.setSessionControlEnabled(from, false);
    }
    view.overrides.delete(from);
    await move();
    assert.ok(!store.residentOpeningHeld(next.taskId));
    expected.push([to, h.probe.opening, mode === "revoked" ? null : mode]);
    await until(() => delivered.length >= expected.length, "opening delivery");
    await move();
    assert.deepEqual(delivered, expected);
    assert.equal(store.residentMove(next.id)?.opening, undefined);
    if (mode === "revoked") break;
    run = next;
  }
});

// Both ways a completion closes the predecessor: a session closure row, or, with
// `managed-session-completion` on (the default), the predecessor's managed episode ending.
for (const managed of [true, false]) for (const mode of ["control", "read", "absent", "revoked", "menu", "menu-read"] as const) {
  test(`real resident move and return preserve ${mode} scope and close only predecessors${managed ? "" : " (managed session completion off)"}`, async (t) => {
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    overrideFeatureFlag(t, "managed-session-completion", managed);
    const h = harness();
    const view = sessionsView(h);
    const { fallback } = fallbackFor(h, view);
    const p = profile(h, { authority: mode === "read" ? { inspectOtherSessions: true } : { controlOtherSessions: true } });
    if (mode === "control" || mode === "read" || mode === "revoked") h.clicks.add("first");
    const first = await h.residents.launch(p.id, { requestId: "first", repoRoot: null }, { mayConsumeControlClick: true });
    assert.ok(first.ok && first.result.state === "launched");
    let run = first.result.run;
    const original = h.registry.getTask(run.taskId)!.sessionId!;
    if (mode === "menu" || mode === "menu-read") h.registry.setSessionControlEnabled(original, true, mode === "menu" ? "control" : "read");
    if (mode === "revoked") {
      assert.ok(h.registry.sessionControlEnabled(original));
      const launch = h.residents.launch.bind(h.residents);
      h.residents.launch = async (...args) => {
        const result = await launch(...args);
        h.residents.sessionControlRevoked(original);
        h.registry.setSessionControlEnabled(original, false);
        return result;
      };
    }
    for (const direction of ["fallback", "primary"]) {
      const from = h.registry.getTask(run.taskId)!.sessionId!;
      // Observe the driver after the fake dispatcher has bound the task. A session without
      // a grant otherwise gets no further observation before the move.
      h.registry.applyDriverEvent(from, { kind: "bound", agentSessionId: `native-${run.taskId}`, transcriptPath: null, modelId: null, pid: null });
      const moved = direction === "fallback" ? await fallback.relaunchOnFallback(run.id, "limit") : await fallback.relaunchOnPrimary(run.id);
      assert.ok(moved.ok && moved.result.state === "launched", JSON.stringify(moved));
      const next = moved.result.run;
      const to = h.registry.getTask(next.taskId)!.sessionId!;
      assert.equal(h.registry.getTask(run.taskId)?.status, "done");
      // An enrolled predecessor ends through its episode; any other through a closure row.
      const episode = openDb().prepare("SELECT end_session_id, state FROM managed_episodes WHERE task_id = ?").get(run.taskId);
      if (managed) {
        assert.ok(episode, "the predecessor enrolled in managed completion");
        assert.deepEqual({ ...episode }, { end_session_id: from, state: "ending" });
      } else {
        assert.equal(episode, undefined, "nothing enrolls with managed session completion off");
        assert.equal(openDb().prepare("SELECT session_id FROM task_session_closures WHERE task_id = ?").get(run.taskId)?.session_id, from);
      }
      assert.equal(h.registry.getTask(next.taskId)?.status, "running");
      assert.equal(h.registry.sessionControlEnabled(from, "read"), false);
      assert.equal(h.registry.sessionControlEnabled(to, "read"), mode !== "absent" && mode !== "revoked");
      assert.equal(h.registry.sessionControlEnabled(to), mode === "control" || mode === "menu");
      assert.equal(store.getResidentRun(next.id)!.run.control.conversationId,
        mode === "control" || mode === "read" ? `native-${next.taskId}` : null);
      h.registry.applyDiscovery([]);
      await h.tasks.sweepMissionSessionClosures();
      assert.equal(h.registry.getSession(from)?.state, "exited");
      assert.equal(h.registry.getSession(to)?.state, "idle");
      assert.equal(h.stopped.filter(id => id === from).length, 1);
      run = next;
    }
  });
}

for (const phase of ["session", "episode", "both", "legacy"]) test(phase === "legacy"
  ? "restart reconciles an accepted operator row missing its early precedence marker"
  : `operator input accepted before binding ${phase === "both" ? "both replacement identities" : "the replacement " + phase} survives restart`, async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
  const view = sessionsView(h);
  const first = fallbackFor(h, view);
  const source = await launched(h, profile(h).id, "early-input");
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  view.overrides.set(from, { openQuestions: 1 });
  const queue = new PendingTurnManager(h.registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async () => assert.fail("input must stay in the outbox"),
  }, { idleSettleMs: 60_000 });
  queue.start();
  t.after(() => queue.stop());
  const identity = h.registry.sessionControlIdentity.bind(h.registry);
  h.registry.sessionControlIdentity = id => phase !== "session" && id !== from ? null : identity(id);
  // The task is addressable before dispatch returns to settleFromEvidence.
  let atAcceptance: ReturnType<typeof store.residentMove> = null;
  const upsert = h.registry.upsertTask.bind(h.registry);
  h.registry.upsertTask = (task, defer) => {
    upsert(task, defer);
    if (phase === "episode" || atAcceptance || !task.sessionId || task.sessionId === from) return;
    atAcceptance = store.residentMove(store.residentRunForTask(task.id)!.run.id);
    assert.ok(queue.submit(task.sessionId, "newer request", true).ok);
  };
  const result = await first.fallback.relaunchOnFallback(source.id, "limit", "older request");
  assert.ok(result.ok && result.result.state === "launched");
  const target = result.result.run;
  const to = h.registry.getTask(target.taskId)!.sessionId!;
  if (phase === "episode") {
    atAcceptance = store.residentMove(target.id);
    assert.ok(queue.submit(to, "newer request", true).ok);
  }
  assert.ok(atAcceptance);
  assert.equal(!!atAcceptance.targetSession, phase === "episode");
  assert.equal(!!atAcceptance.identity, phase === "session");
  assert.equal(store.residentMove(target.id)?.superseded, true);
  if (phase === "legacy") {
    // Simulate an earlier daemon that committed the outbox row before binding.
    openDb().prepare("UPDATE resident_runs SET handoff = json_remove(handoff, '$.superseded') WHERE id = ?").run(target.id);
  }
  const key = noteKeyFor(h.registry.getSession(to)!);
  assert.deepEqual(listPendingTurns(key).map(row => row.text), ["newer request"]);
  queue.stop();
  await first.fallback.stop();
  await h.residents.stop();
  await h.tasks.stop();
  const restored = harness(h.probe);
  restoreSession(restored, source.taskId);
  restoreSession(restored, target.taskId);
  const second = fallbackFor(restored, sessionsView(restored));
  await until(() => second.completed.length, "takeover after early input");
  assert.deepEqual(second.submitted, []);
  assert.equal(store.residentMove(target.id)?.message, undefined);
  assert.equal(store.holdLateMoveMessage(target.id, "older request"), false);
  assert.deepEqual(listPendingTurns(key).map(row => row.text), ["newer request"]);
});

for (const stage of ["queued", "delivered"]) for (const path of ["live", "restart", "cancel"]) test(`new input ${stage} on the replacement before takeover wins during ${path}`, async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
  const view = sessionsView(h);
  const first = fallbackFor(h, view);
  const source = await launched(h, profile(h).id, "pre-takeover");
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  view.overrides.set(from, { openQuestions: 1 });
  const moved = await first.fallback.relaunchOnFallback(source.id, "limit", "older request");
  assert.ok(moved.ok && moved.result.state === "launched");
  const target = moved.result.run;
  const to = h.registry.getTask(target.taskId)!.sessionId!;
  const pending = store.residentMove(target.id)!;
  assert.ok(!pending.settled && pending.identity);
  assert.equal(pending.message, "older request");
  assert.equal(pending.identity.episodeId, h.registry.workEpisodeForSession(to)?.episodeId);
  const key = noteKeyFor(h.registry.getSession(to)!);
  if (stage === "queued") {
    // Commit the operator row through the real composer/voice outbox, without
    // letting its drain or a driver delivery notification resolve the race.
    const queue = new PendingTurnManager(h.registry, {
      ...unexpectedActiveSdkDelivery,
      sendWhenIdle: async () => assert.fail("operator input must still be queued"),
    }, { idleSettleMs: 60_000 });
    queue.start();
    try {
      if (path === "live") {
        // A failure to record precedence must roll back the operator row too.
        openDb().exec(`CREATE TEMP TRIGGER reject_supersession BEFORE UPDATE OF handoff ON resident_runs
          WHEN json_extract(NEW.handoff, '$.superseded') = 1
          BEGIN SELECT RAISE(ABORT, 'fixture supersession failure'); END`);
        try {
          assert.throws(() => queue.submit(to, "unaccepted request", true), /fixture supersession failure/);
          assert.deepEqual(listPendingTurns(key), []);
          assert.equal(store.residentMove(target.id)?.message, "older request");
        } finally {
          openDb().exec("DROP TRIGGER reject_supersession");
        }
      }
      const accepted = path === "restart"
        ? queue.submitSpoken(to, "newer request", "pre-takeover-voice")
        : queue.submit(to, "newer request", true);
      assert.ok(accepted.ok);
      assert.deepEqual(listPendingTurns(key).map(row => row.text), ["newer request"]);
    } finally {
      queue.stop();
    }
  } else {
    view.deliverHuman(to, "newer request");
  }
  assert.deepEqual(first.submitted, []);
  assert.deepEqual(first.completed, []);

  let active = first;
  if (path === "restart") {
    await first.fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();
    const restored = harness(h.probe);
    restoreSession(restored, source.taskId);
    restoreSession(restored, target.taskId);
    active = fallbackFor(restored, sessionsView(restored));
  } else {
    if (path === "cancel") h.applied.delete(to);
    view.overrides.delete(from);
  }
  if (path === "cancel") {
    await until(() => store.getResidentRun(target.id)?.run.endedAt, "cancelled takeover");
    assert.equal(store.returnedResidentMessage(source.id)?.message, "older request");
    assert.deepEqual(active.completed, []);
  } else {
    const completion = await until(() => active.completed[0], "takeover after newer input");
    assert.equal(completion.taskId, source.taskId);
    assert.ok(store.residentMove(target.id)?.settled);
    assert.equal(store.residentMove(target.id)?.message, undefined);
    assert.equal(store.holdLateMoveMessage(target.id, "older request"), false);
    await active.fallback.relaunchOnFallback(source.id, "limit", "older request");
    assert.equal(active.completed.length, 1);
  }
  assert.deepEqual(active.submitted, []);
  if (stage === "queued") assert.deepEqual(listPendingTurns(key).map(row => row.text), ["newer request"]);
});

for (const changed of [false, true]) test(changed
  ? "cancellation after a changed conversation preserves the unanswered message across a second restart until answered"
  : "a paused handoff waits for operator input, survives restart and queues the held message once", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const first = fallbackFor(h, view);
  const p = profile(h, { authority: { inspectOtherSessions: true } });
  h.clicks.add("start");
  const launch = await h.residents.launch(p.id, { requestId: "start", repoRoot: REPO }, { mayConsumeControlClick: true });
  assert.ok(launch.ok && launch.result.state === "launched");
  const old = launch.result.run;
  const from = h.registry.getTask(old.taskId)!.sessionId!;
  const start = h.residents.launch.bind(h.residents);
  h.residents.launch = async (...args) => {
    const result = await start(...args);
    view.overrides.set(from, { openQuestions: 1 });
    return result;
  };
  h.probe.opening = "Begin the original standing task";
  const moved = await first.fallback.relaunchOnFallback(old.id, "limit", "still unanswered");
  assert.ok(moved.ok);
  assert.equal(h.registry.getTask(old.taskId)?.status, "running");
  assert.equal(h.registry.sessionControlEnabled(from, "read"), true);
  assert.deepEqual(first.submitted, []);
  await first.fallback.stop();
  await h.residents.stop();
  await h.tasks.stop();
  const restored = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
  const next = moved.result.run;
  restoreSession(restored, old.taskId);
  assert.ok(store.residentOpeningHeld(next.taskId));
  store.residentOpeningForTask(next.taskId, `sdk:${next.taskId}`, true)?.("resume instruction");
  assert.equal(store.residentMove(next.id)?.opening, h.probe.opening);
  restoreSession(restored, next.taskId, changed ? "different" : undefined);
  restored.residents.watchRestoredGrants();
  const second = fallbackFor(restored, sessionsView(restored));
  if (changed) {
    await until(() => store.getResidentRun(old.id)?.run.pauseReason === null, "resume after identity change");
    const to = `sdk:${next.taskId}`;
    const state = second.fallback as unknown as { unanswered: Map<string, string>; retries: Map<string, unknown> };
    assert.equal(state.unanswered.get(from), "still unanswered");
    assert.equal(state.retries.size, 0);
    assert.equal(restored.registry.getTask(old.taskId)?.status, "running");
    assert.ok(restored.registry.sessionControlEnabled(from, "read"));
    assert.equal(restored.registry.sessionControlEnabled(to, "read"), false);
    assert.equal(restored.registry.getSession(to)?.agentSessionId, "different");
    assert.equal(restored.registry.getTask(next.taskId)?.sessionId, to);
    assert.ok(store.getResidentRun(next.id)?.run.endedAt);
    assert.deepEqual(second.submitted, []);
    assert.deepEqual(second.completed, []);
    assert.equal(store.residentMove(next.id)?.message, undefined);
    assert.equal(store.returnedResidentMessage(old.id)?.message, "still unanswered");
    assert.equal(store.residentMove(next.id)?.opening, undefined);
    assert.deepEqual(listPendingTurns(`native-${next.taskId}`), []);
    await second.fallback.stop();
    await restored.residents.stop();
    await restored.tasks.stop();

    const again = harness();
    restoreSession(again, old.taskId);
    again.residents.watchRestoredGrants();
    const resumed = sessionsView(again);
    const third = fallbackFor(again, resumed);
    assert.deepEqual([...(third.fallback as unknown as typeof state).unanswered], [[from, "still unanswered"]]);
    assert.deepEqual(third.submitted, []);
    resumed.endTurn(from, null);
    assert.equal(store.returnedResidentMessage(old.id), null);
    await third.fallback.stop();
    const fourth = fallbackFor(again, sessionsView(again));
    assert.equal((fourth.fallback as unknown as typeof state).unanswered.size, 0);
    assert.deepEqual(fourth.submitted, []);
    return;
  }
  await until(() => second.submitted.length, "completion after restart");
  const to = restored.registry.getTask(next.taskId)!.sessionId!;
  assert.equal(restored.registry.sessionControlEnabled(to, "read"), true);
  assert.equal(restored.registry.sessionControlEnabled(to), false);
  await second.fallback.relaunchOnFallback(old.id, "limit", "still unanswered");
  assert.deepEqual(second.submitted, [{ sessionId: to, text: "still unanswered" }]);
  assert.equal(store.residentMove(next.id)?.message, undefined);
  const key = `native-${next.taskId}`;
  assert.deepEqual(listPendingTurns(key).map(turn => turn.text), [h.probe.opening]);
  await second.fallback.stop();
  await restored.residents.stop();
  await restored.tasks.stop();

  // The outbox can start before the daemon has restored the durable grant.
  const recovered = harness();
  restoreSession(recovered, next.taskId);
  recovered.registry.applyDriverEvent(to, { kind: "bound", agentSessionId: key, transcriptPath: null, modelId: null, pid: null });
  const accepted: unknown[] = [];
  const queue = new PendingTurnManager(recovered.registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async (id, turn, guard) => {
      const blocker = guard?.();
      if (blocker) throw new Error(blocker);
      accepted.push([turn.text, recovered.registry.sessionControlGrant(id)?.scope]);
      return "started";
    },
  }, { idleSettleMs: 0 });
  queue.start();
  t.after(() => queue.stop());
  await delay(25);
  assert.deepEqual(accepted, []);
  recovered.residents.watchRestoredGrants();
  await until(() => !listPendingTurns(key).length, "restored read-only opening");
  assert.deepEqual(accepted, [[h.probe.opening, "read"]]);
  assert.equal(second.completed.length, 1);
});

test("launch-time fallback cannot use a desktop click or a previous session as primary policy evidence", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const p = profile(h, { authority: { inspectOtherSessions: true } });
  const existing = await launched(h, p.id, "previous");
  assert.ok(h.applied.has(h.registry.getTask(existing.taskId)!.sessionId!));
  h.probe.present = false;
  h.clicks.add("trusted");
  for (const requestId of ["trusted", "untrusted"]) {
    const launch = await h.residents.launch(p.id, { requestId, repoRoot: REPO }, { mayConsumeControlClick: true });
    assert.ok(!launch.ok && "error" in launch);
    assert.match(launch.error, /cannot verify/i);
    assert.equal(store.residentRunIdentityByRequest(requestId), null);
  }
  assert.ok(h.clicks.has("trusted"));
  assert.equal(h.registry.listTasks().length, 1);
});

test("all-native exhaustion preserves the request and read-only grant through a failed dispatch, retry and return", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  h.residents.mcpCatalog.read = async () => assert.fail("the native harness loads its own servers");
  const p = profile(h, { name: "Native", mcp: { nativeSources: "all" }, authority: { inspectOtherSessions: true } });
  h.clicks.add("native");
  const start = await h.residents.launch(p.id, { requestId: "native", repoRoot: REPO }, { mayConsumeControlClick: true });
  assert.ok(start.ok && start.result.state === "launched", JSON.stringify(start));
  const source = start.result.run;
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  assert.equal(await residentWorkspaceForTask("claude", source.taskId, "auto"), "observe", "restore observes without imposing policy");
  assert.ok(h.applied.has(from), "the primary's driver was asked to observe");
  assert.equal(h.registry.sessionControlGrant(from)?.scope, "read");
  assert.deepEqual(h.notices, []);
  const view = sessionsView(h);
  const { fallback, submitted } = fallbackFor(h, view);
  h.refuseDispatch.add("codex");
  h.probe.blockedUntil = Date.now() + 60_000;
  view.deliverHuman(from, "still unanswered");
  view.endTurn(from, { kind: "exhausted", message: "usage limit" });
  await until(() => store.getResidentRun(source.id)?.run.fallbackProblem, "the startup refusal");
  assert.equal(store.returnedResidentMessage(source.id)?.message, "still unanswered");
  assert.equal(h.registry.sessionControlGrant(from)?.scope, "read");
  assert.equal(h.registry.getTask(source.taskId)?.status, "running");
  assert.deepEqual(submitted, []);
  assert.deepEqual(h.notices, []);

  h.refuseDispatch.delete("codex");
  view.endTurn(from, { kind: "exhausted", message: "usage limit again" });
  const moved = await fallback.relaunchOnFallback(source.id, "usage limit again");
  assert.ok(moved.ok && moved.result.state === "launched", JSON.stringify(moved));
  const next = moved.result.run;
  const to = h.registry.getTask(next.taskId)!.sessionId!;
  assert.equal(h.registry.getTask(source.taskId)?.status, "done");
  assert.equal(h.registry.sessionControlGrant(from), null);
  assert.equal(h.registry.sessionControlGrant(to)?.scope, "read");
  assert.deepEqual(submitted, [{ sessionId: to, text: "still unanswered" }]);
  assert.deepEqual(h.notices, [{
    title: "Native switched to Codex",
    body: "The resident is using all native MCP sources on Codex. Connectors, tools, logins and access may differ from Claude Code.",
  }]);

  // A failed return leaves the wake and grant on Codex. Failure to post the
  // advisory report on the next successful return does not stop takeover.
  h.probe.blockedUntil = null;
  h.refuseDispatch.add("claude");
  assert.equal(await fallback.returnAtWake(next), false);
  assert.equal(h.registry.sessionControlGrant(to)?.scope, "read");
  assert.equal(h.notices.length, 1);
  h.refuseDispatch.delete("claude");
  h.probe.noticeFailure = new Error("fixture notice failure");
  const log = t.mock.method(console, "error", () => {});
  assert.equal(await fallback.returnAtWake(next), true);
  const returned = h.registry.listTasks().find(task => task.agent === "claude" && task.status === "running")!;
  assert.equal(h.registry.sessionControlGrant(returned.sessionId!)?.scope, "read");
  assert.equal(h.registry.sessionControlGrant(to), null);
  assert.equal(h.registry.getTask(next.taskId)?.status, "done");
  assert.deepEqual(submitted, [{ sessionId: to, text: "still unanswered" }]);
  assert.ok(log.mock.calls.some(call => call.arguments.join(" ").includes("fixture notice failure")));
});

test("a driver exhaustion retries a failed closure transaction without transferring authority early", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  // The failure is injected on the session closure row, the path a completion takes when the
  // session has no managed episode; `managed-session-completion` is on by default, so it is off here.
  overrideFeatureFlag(t, "managed-session-completion", false);
  const h = harness();
  const view = sessionsView(h);
  const { completed } = fallbackFor(h, { ...view, registry: h.registry });
  h.clicks.add("verified");
  const p = profile(h, { authority: { controlOtherSessions: true } });
  const launch = await h.residents.launch(p.id, { requestId: "verified", repoRoot: REPO }, { mayConsumeControlClick: true });
  assert.ok(launch.ok && launch.result.state === "launched");
  const source = launch.result.run;
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  const forged = await h.residents.launch(p.id, { requestId: residentFallbackRequestId(source.id), repoRoot: REPO });
  assert.equal(forged.ok, false);
  openDb().exec(`CREATE TEMP TRIGGER refuse_stop BEFORE INSERT ON task_session_closures
    BEGIN SELECT RAISE(ABORT, 'fixture closure failure'); END`);
  let to: string;
  try {
    h.registry.applyDriverEvent(from, { kind: "turn_done", usage: null, failure: { kind: "exhausted", message: "limit" } });
    const target = await until(() => {
      const reserved = store.residentRunIdentityByRequest(residentFallbackRequestId(source.id));
      const next = reserved && store.getResidentRun(reserved.id)?.run;
      return next?.launchState === "launched" ? next : null;
    }, "real driver handoff");
    to = h.registry.getTask(target.taskId)!.sessionId!;
    assert.equal(h.registry.getTask(source.taskId)?.status, "running");
    assert.ok(h.registry.sessionControlEnabled(from));
    assert.equal(h.registry.sessionControlEnabled(to, "read"), false);
    assert.equal(store.getResidentRun(target.id)?.run.control.authorizedAt, null);
  } finally {
    openDb().exec("DROP TRIGGER refuse_stop");
  }
  await until(() => completed.length, "closure retry");
  assert.equal(h.registry.getTask(source.taskId)?.status, "done");
  assert.equal(h.registry.sessionControlEnabled(from, "read"), false);
  assert.ok(h.registry.sessionControlEnabled(to));
  assert.equal(completed.length, 1);
});

test("an all-native replacement with a different conversation receives no grant, message or switch notice", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, completed, submitted } = fallbackFor(h, view);
  h.clicks.add("bound");
  const p = profile(h, { authority: { controlOtherSessions: true }, mcp: { nativeSources: "all" } });
  const launch = await h.residents.launch(p.id, { requestId: "bound", repoRoot: REPO }, { mayConsumeControlClick: true });
  assert.ok(launch.ok && launch.result.state === "launched");
  const source = launch.result.run;
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  view.overrides.set(from, { permissionMode: "plan" });
  const refused = await fallback.relaunchOnFallback(source.id, "limit");
  assert.ok("refused" in refused && refused.refused.includes("permission mode"));
  view.overrides.delete(from);
  const start = h.residents.launch.bind(h.residents);
  h.residents.launch = async (...args) => {
    const launched = await start(...args);
    assert.ok(launched.ok && launched.result.state === "launched");
    const task = h.registry.getTask(launched.result.run.taskId)!;
    const to = task.sessionId!;
    h.registry.applyDriverEvent(to, { kind: "bound", agentSessionId: "different", pid: null, transcriptPath: null, modelId: null });
    // Keep the original task and session id even if binding the new conversation detached it.
    h.registry.upsertTask(task);
    assert.equal(h.registry.getSession(to)?.agentSessionId, "different");
    return launched;
  };
  const next = await fallback.relaunchOnFallback(source.id, "limit", "private message");
  assert.equal(next.ok, false);
  const id = store.residentRunIdentityByRequest(residentFallbackRequestId(source.id))!.id;
  const attempted = store.getResidentRun(id)!.run;
  const to = h.registry.getTask(attempted.taskId)!.sessionId!;
  assert.ok(attempted.endedAt);
  assert.equal(h.registry.getSession(to)?.state, "idle");
  assert.equal(h.registry.sessionControlEnabled(to, "read"), false);
  assert.equal(store.getResidentRun(source.id)?.run.pauseReason, null);
  assert.equal(h.registry.getTask(source.taskId)?.status, "running");
  const state = fallback as unknown as { unanswered: Map<string, string>; retries: Map<string, unknown> };
  assert.equal(state.unanswered.get(from), "private message");
  assert.equal(store.returnedResidentMessage(source.id)?.message, "private message");
  assert.equal(state.retries.size, 0);
  assert.equal((await fallback.relaunchOnFallback(source.id, "limit")).ok, false);
  view.deliverHuman(from, "new request");
  assert.equal(store.returnedResidentMessage(source.id), null);
  assert.equal(state.unanswered.get(from), "new request");
  assert.ok(h.registry.sessionControlEnabled(from));
  assert.deepEqual({ completed, submitted }, { completed: [], submitted: [] });
  assert.deepEqual(h.notices, []);
});

test("a target with edit-only approvals cannot stand in for automatic workspace review", async () => {
  const { residentPermissionProblem } = await import("../src/server/residents/fallback.ts");
  assert.equal(residentPermissionProblem("claude", "auto"), null);
  assert.equal(residentPermissionProblem("codex", "approveForMe"), null);
  assert.match(residentPermissionProblem("gemini", "acceptEdits")!, /automatic review.*workspace command sandbox/);
  for (const mode of ["readOnly", "askForApproval", "fullAccess", null] as const) {
    assert.match(residentPermissionProblem("codex", mode)!, /restore approveForMe/);
  }
});

test("an unexpected workspace refresh rejection gives the primary safe permission guidance and keeps the unanswered request", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { submitted, completed } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "unexpected-refresh-error");
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  t.mock.method(console, "error", () => {});
  h.probe.refreshResidentWorkspace = async () => { throw new Error("private SDK output"); };

  view.deliverHuman(from, "finish the report");
  view.endTurn(from, { kind: "exhausted", message: "weekly limit" });
  const primary = await until(() => h.registry.listResidentRuns().find(row => row.id === run.id && row.fallbackProblem),
    "permission guidance on the unanswered primary");
  const diagnostic = "Cannot verify the running command sandbox and tool permissions. Check custom permission rules, update the harness and relaunch.";
  assert.equal(primary.executionSlot, "primary");
  assert.equal(primary.fallbackProblem, diagnostic);
  assert.doesNotMatch(primary.fallbackProblem, /private SDK output/);
  const stored = store.getResidentRun(run.id)!.run;
  assert.equal(stored.endedAt, null);
  assert.equal(stored.fallbackProblem, diagnostic);
  assert.equal(store.returnedResidentMessage(run.id)?.message, "finish the report");
  assert.deepEqual({ submitted, completed }, { submitted: [], completed: [] });
});

for (const phase of ["initial check", "takeover"]) test(`an unknown workspace failure at ${phase} never exposes SDK output or marks an already answered turn blocked`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { submitted } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "delayed-report");
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  const log = t.mock.method(console, "error", () => {});
  let failReport!: (error: Error) => void;
  const report = new Promise<void>((_resolve, reject) => { failReport = reject; });
  let checks = 0;
  h.probe.refreshResidentWorkspace = id => {
    if (id !== from) return;
    checks++;
    return phase === "takeover" && checks === 1 ? Promise.resolve() : report;
  };
  view.deliverHuman(from, "first");
  view.endTurn(from, { kind: "exhausted", message: "limit" });
  await until(() => checks === (phase === "takeover" ? 2 : 1), "the delayed source refresh");
  view.deliverHuman(from, "new request");
  view.endTurn(from, null);
  failReport(new Error("private SDK output"));
  await until(() => log.mock.calls.some(call => String(call.arguments[0]).includes("could not move")), "the stale refusal");
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /private SDK output/);
  assert.equal(h.registry.listResidentRuns().find(row => row.id === run.id)?.fallbackProblem, undefined);
  assert.equal(store.getResidentRun(run.id)?.run.fallbackProblem, undefined);
  assert.equal(store.returnedResidentMessage(run.id), null);
  assert.deepEqual(submitted, []);
});

test("a refused takeover warns the primary when a newer request also exhausts and retries only the newer request", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, submitted, completed } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "newer-exhaustion");
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  const exhausted = { kind: "exhausted", message: "weekly limit" } as const;
  const diagnostic = "Claude Code reported no command sandbox.";
  t.mock.method(console, "error", () => {});
  let refuse: (() => void) | undefined;
  let checks = 0;
  h.probe.refreshResidentWorkspace = id => {
    if (id !== from) return;
    checks++;
    if (checks !== 2) return Promise.resolve();
    return new Promise<void>((_resolve, reject) => {
      refuse = () => reject(new ResidentWorkspaceError(diagnostic));
    });
  };

  view.deliverHuman(from, "first request");
  view.endTurn(from, exhausted);
  const refuseTakeover = await until(() => refuse, "the primary's takeover permission check");
  const pending = fallback.relaunchOnFallback(run.id, "join");
  view.deliverHuman(from, "newer request");
  view.endTurn(from, exhausted);
  refuseTakeover();
  const result = await pending;
  assert.equal("refused" in result && result.refused, diagnostic);
  const primary = h.registry.listResidentRuns().find(row => row.id === run.id);
  assert.ok(primary);
  assert.equal(primary.fallbackProblem, diagnostic);
  assert.equal(primary.pauseReason, null);
  assert.equal(store.getResidentRun(run.id)!.run.endedAt, null);
  assert.equal(store.returnedResidentMessage(run.id)?.message, "newer request");
  assert.deepEqual({ submitted, completed }, { submitted: [], completed: [] });

  view.endTurn(from, exhausted);
  await until(() => submitted.length, "the saved newer request after a verified retry");
  assert.deepEqual(submitted.map(row => row.text), ["newer request"]);
  assert.equal(completed.length, 1);
});

test("a synchronous workspace refresh failure shows the exact diagnostic on the primary and preserves the unanswered request", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { submitted, completed } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "sync-refresh-failure");
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  const diagnostic = "Claude Code tool permissions are inactive. Check managed policy before relaunching.";
  t.mock.method(console, "error", () => {});
  h.probe.refreshResidentWorkspace = () => { throw new ResidentWorkspaceError(diagnostic); };

  view.deliverHuman(from, "triage the backlog");
  view.endTurn(from, { kind: "exhausted", message: "weekly limit" });
  const primary = await until(() => h.registry.listResidentRuns().find(row => row.id === run.id && row.fallbackProblem),
    "the synchronous refusal on the live primary");
  assert.equal(primary.fallbackProblem, diagnostic);
  assert.equal(primary.executionSlot, "primary");
  assert.equal(store.getResidentRun(run.id)!.run.endedAt, null);
  assert.equal(store.returnedResidentMessage(run.id)?.message, "triage the backlog");
  assert.deepEqual({ submitted, completed }, { submitted: [], completed: [] });
});

for (const recovery of ["handoff", "answer"]) test(`a refused workspace refresh preserves the request and reports the cause until ${recovery}`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { submitted, completed } = fallbackFor(h, view);
  const run = await launched(h, profile(h).id, "blocked");
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  assert.ok(h.registry.setSessionControlEnabled(from, true, "read"));
  const diagnostic = "Claude Code reported no command sandbox.";
  const failure = { kind: "exhausted", message: "weekly limit" } as const;
  const log = t.mock.method(console, "error", () => {});
  h.probe.refreshResidentWorkspace = async () => { throw new ResidentWorkspaceError(diagnostic); };
  view.deliverHuman(from, "keep this");
  view.endTurn(from, failure);
  await until(() => h.registry.listResidentRuns().find(r => r.id === run.id)?.fallbackProblem, "the refusal on the live run");
  assert.ok(log.mock.calls.some(call => String(call.arguments[0]).includes(diagnostic)));
  const stored = store.getResidentRun(run.id)!.run;
  assert.equal(residentRunSummary(stored)?.fallbackProblem, diagnostic);
  assert.equal(stored.fallbackReason, null);
  assert.equal(store.returnedResidentMessage(run.id)?.message, "keep this");
  assert.equal(h.registry.listTasks().length, 1);
  assert.ok(h.registry.sessionControlEnabled(from, "read"));
  assert.deepEqual({ submitted, completed }, { submitted: [], completed: [] });
  h.probe.refreshResidentWorkspace = () => Promise.resolve();
  if (recovery === "handoff") {
    view.endTurn(from, failure);
    await until(() => submitted.length, "the saved request after a verified retry");
    assert.deepEqual(submitted.map(row => row.text), ["keep this"]);
    assert.equal(completed.length, 1);
    assert.equal(h.registry.listResidentRuns().some(r => r.fallbackProblem), false);
  } else {
    const held = store.returnedResidentMessage(run.id);
    view.endTurn(from, { kind: "capacity", message: "model overloaded" });
    assert.equal(h.registry.listResidentRuns().find(row => row.id === run.id)?.fallbackProblem, diagnostic);
    assert.equal(store.getResidentRun(run.id)?.run.fallbackProblem, diagnostic);
    assert.deepEqual(store.returnedResidentMessage(run.id), held);
    assert.deepEqual({ submitted, completed }, { submitted: [], completed: [] });

    view.endTurn(from, null);
    assert.equal(h.registry.listResidentRuns().find(row => row.id === run.id)?.fallbackProblem, undefined);
    assert.equal(store.getResidentRun(run.id)?.run.fallbackProblem, undefined);
    assert.equal(store.returnedResidentMessage(run.id), null);
    assert.deepEqual(submitted, []);
  }
});

test("a late refusal cannot overwrite or republish an ended primary's fallback warning", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const run = await launched(h, profile(h).id, "late-refusal");
  assert.equal(run.executionSlot, "primary");
  const warnings: Array<string | undefined> = [];
  t.after(h.registry.subscribe(event => {
    if (event.type === "resident_run_upsert" && event.run.id === run.id) warnings.push(event.run.fallbackProblem);
  }));
  const original = "Claude Code reported no command sandbox.";
  h.residents.reportFallbackProblem(run.id, original);
  assert.deepEqual(warnings, [original]);

  h.residents.endRun(run.id);
  const ended = store.getResidentRun(run.id)!.run;
  assert.notEqual(ended.endedAt, null);
  assert.equal(ended.fallbackProblem, original);

  h.residents.reportFallbackProblem(run.id, "Claude permissions changed during verification. Retry the move.");
  assert.equal(store.getResidentRun(run.id)!.run.fallbackProblem, original);
  assert.deepEqual(warnings, [original]);
  assert.equal(h.registry.listResidentRuns().some(row => row.id === run.id), false);
});

test("a scheduled wake leaves the blocked fallback warning and unanswered operator request intact on the primary", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  fallbackFor(h, view);
  const run = await launched(h, profile(h, { loop: { enabled: true } }).id, "blocked-wake");
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  const diagnostic = "Claude Code reported no command sandbox.";
  const warning = () => h.registry.listResidentRuns().find(row => row.id === run.id)?.fallbackProblem;
  t.mock.method(console, "error", () => {});
  h.probe.refreshResidentWorkspace = async () => { throw new ResidentWorkspaceError(diagnostic); };
  view.deliverHuman(from, "finish the report");
  view.endTurn(from, { kind: "exhausted", message: "weekly limit" });
  assert.equal(await until(warning, "the blocked warning on the live primary"), diagnostic);
  const held = store.returnedResidentMessage(run.id);
  assert.equal(held?.message, "finish the report");

  const wake = loopStore.claimResidentWake(run.id, "loop", 0, Date.now());
  assert.ok(wake);
  loopStore.settleResidentClaim(wake, "sent", Date.now());
  assert.equal(loopStore.residentTurnOrigin(run.id), "wake");
  view.endTurn(from, null);

  assert.equal(warning(), diagnostic);
  assert.equal(store.getResidentRun(run.id)!.run.fallbackProblem, diagnostic);
  assert.deepEqual(store.returnedResidentMessage(run.id), held);
});

test("a primary with the expected mode but no applied workspace policy cannot move", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const { fallback, completed, submitted } = fallbackFor(h, sessionsView(h));
  const launch = await h.residents.launch(profile(h).id, { requestId: "policy", repoRoot: REPO });
  assert.ok(launch.ok && launch.result.state === "launched");
  const source = launch.result.run;
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  assert.equal(await residentWorkspaceForTask("claude", source.taskId, "auto"), "observe",
    "enabling fallback must leave the original primary's native network policy intact");
  assert.ok(h.applied.delete(from), "simulate a native policy that cannot transfer");
  const result = await fallback.relaunchOnFallback(source.id, "limit", "keep this");
  assert.ok("refused" in result && result.refused.includes("Cannot verify the running command sandbox"));
  assert.match(result.refused, /direct network/);
  assert.equal(store.getResidentRun(source.id)?.run.pauseReason, null);
  assert.equal(h.registry.listTasks().length, 1);
  assert.deepEqual({ completed, submitted }, { completed: [], submitted: [] });
});

for (const direction of ["fallback", "return"]) test(`resident handoff rechecks Claude tool rules at ${direction} takeover before closing or transferring access`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const source = direction === "fallback" ? await launched(h, profile(h).id, "initial") : await onFallback(h);
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  assert.ok(h.registry.setSessionControlEnabled(from, true, "read"));
  const { fallback, completed, submitted } = fallbackFor(h, sessionsView(h));
  const checked: string[] = [];
  h.probe.refreshResidentWorkspace = id => {
    if (h.registry.getSession(id)?.agent !== "claude") return;
    checked.push(id);
    // The initial source check succeeds. The CLI then reports a new deny
    // rule while the replacement launches, despite the original mode.
    if (id === from && checked.length === 1) return Promise.resolve();
    return Promise.reject(new Error("custom tool rule"));
  };
  const result = direction === "fallback" ? await fallback.relaunchOnFallback(source.id, "limit", "keep this")
    : await fallback.relaunchOnPrimary(source.id);
  assert.ok("refused" in result && /custom permission rules/.test(result.refused), JSON.stringify(result));
  const request = direction === "fallback" ? residentFallbackRequestId(source.id) : `resident-return:${source.id}`;
  const target = store.residentRunIdentityByRequest(request)!;
  const to = h.registry.getTask(target.taskId)!.sessionId!;
  assert.deepEqual(checked, direction === "fallback" ? [from, from] : [to]);
  assert.equal(store.getResidentRun(source.id)!.run.pauseReason, null);
  assert.equal(store.getResidentRun(source.id)!.run.endedAt, null);
  assert.ok(h.registry.sessionControlEnabled(from, "read"));
  assert.ok(!h.registry.sessionControlEnabled(to, "read"));
  assert.deepEqual({ completed, submitted }, { completed: [], submitted: [] });
  if (direction === "fallback") {
    assert.equal(store.returnedResidentMessage(source.id)?.message, "keep this");
    assert.equal(h.registry.listResidentRuns().find(row => row.id === source.id)?.fallbackProblem, result.refused);
  }
});

for (const lostPolicy of [false, true]) test(lostPolicy
  ? "loss of the primary's applied workspace policy during launch cancels takeover despite unchanged mode"
  : "a target approval override during launch resumes the predecessor without moving its grant", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback, completed, submitted } = fallbackFor(h, view);
  h.clicks.add("verified");
  const p = profile(h, { authority: { controlOtherSessions: true } });
  const launch = await h.residents.launch(p.id, { requestId: "verified", repoRoot: REPO }, { mayConsumeControlClick: true });
  assert.ok(launch.ok && launch.result.state === "launched");
  const source = launch.result.run;
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  const start = h.residents.launch.bind(h.residents);
  h.residents.launch = async (...args) => {
    const result = await start(...args);
    assert.ok(result.ok && result.result.state === "launched");
    if (lostPolicy) h.applied.delete(from);
    else view.overrides.set(h.registry.getTask(result.result.run.taskId)!.sessionId!, { permissionMode: "fullAccess" });
    return result;
  };
  const result = await fallback.relaunchOnFallback(source.id, "limit", "keep this");
  assert.ok("refused" in result && result.refused.includes(lostPolicy ? "Cannot verify the running command sandbox" : "restore approveForMe"));
  assert.equal(store.returnedResidentMessage(source.id)?.message, "keep this");
  assert.equal(store.getResidentRun(source.id)?.run.pauseReason, null);
  assert.ok(h.registry.sessionControlEnabled(from));
  assert.deepEqual({ completed, submitted }, { completed: [], submitted: [] });
});

for (const path of ["wake", "restart", "revoked", "interrupted retry", "refused takeover", "refused takeover and restart"]) test(`failed primary return retries once at a later eligible check via ${path}`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  let h = harness();
  const view = sessionsView(h);
  let active = fallbackFor(h, view);
  const p = profile(h, { authority: { inspectOtherSessions: true } });
  h.clicks.add("trusted");
  const launch = await h.residents.launch(p.id, { requestId: "trusted", repoRoot: REPO }, { mayConsumeControlClick: true });
  assert.ok(launch.ok && launch.result.state === "launched");
  const run = await moveToFallback(h, launch.result.run.id);
  const primarySession = h.registry.getTask(launch.result.run.taskId)!.sessionId!;
  const from = h.registry.getTask(run.taskId)!.sessionId!;
  assert.equal(run.executionSlot, "fallback");
  assert.ok(h.registry.sessionControlEnabled(from, "read"));
  view.deliverHuman(from, "finish the report");
  view.endTurn(from, { kind: "exhausted", message: "limit" });
  h.probe.present = true;
  const refused = path.startsWith("refused takeover");
  const start = h.residents.launch.bind(h.residents);
  if (refused) {
    h.residents.launch = async (...args) => {
      const result = await start(...args);
      assert.ok(result.ok && result.result.state === "launched");
      h.applied.delete(h.registry.getTask(result.result.run.taskId)!.sessionId!);
      return result;
    };
  } else h.refuseDispatch.add("claude");
  assert.equal(await active.fallback.returnAtWake(run), false);
  h.residents.launch = start;
  const failed = store.residentRunIdentityByRequest(`resident-return:${run.id}`)!;
  const replay = await active.fallback.relaunchOnPrimary(run.id);
  if (refused) {
    assert.ok("refused" in replay);
    assert.equal(store.residentMoveAttempt(run.id, "primary"), `resident-return:${run.id}`);
    assert.ok(store.getResidentRun(failed.id)?.run.endedAt);
    assert.ok(!store.residentMove(failed.id)?.settled);
    assert.equal(h.registry.sessionControlEnabled(from, "read"), true);
  } else assert.ok("result" in replay && replay.result.run.id === failed.id && replay.result.state === "failed");
  assert.equal(h.registry.getTask(run.taskId)?.status, "running");
  assert.equal(store.returnedResidentMessage(run.id)?.message, "finish the report");
  assert.deepEqual(h.stopped, []);
  assert.deepEqual(active.submitted, []);
  if (path === "interrupted retry") {
    assert.equal(await active.fallback.returnAtWake(run), false);
    const second = store.residentRunIdentityByRequest(store.residentMoveAttempt(run.id, "primary"))!;
    assert.notEqual(second.id, failed.id);
    assert.equal(second.launchState, "failed");
    assert.equal(store.returnedResidentMessage(run.id)?.message, "finish the report");
    view.overrides.set(from, { openQuestions: 1 });
  }
  h.refuseDispatch.clear();
  if (path.endsWith("restart")) {
    await active.fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();
    h = harness();
    restoreSession(h, run.taskId);
    h.residents.watchRestoredGrants();
    active = fallbackFor(h, sessionsView(h));
    await active.fallback.returnCheck(run.id);
  } else {
    if (path === "revoked") {
      h.residents.sessionControlRevoked(from);
      h.registry.setSessionControlEnabled(from, false);
    }
    const wake = () => active.fallback.returnAtWake(run);
    assert.deepEqual(await Promise.all([wake(), wake()]), [true, true]);
  }
  if (path === "interrupted retry") {
    const pending = store.residentRunIdentityByRequest(store.residentMoveAttempt(run.id, "primary"))!;
    assert.equal(pending.launchState, "launched");
    assert.equal(h.registry.getTask(run.taskId)?.status, "running");
    assert.deepEqual(active.submitted, []);
    await active.fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();
    h = harness();
    restoreSession(h, run.taskId);
    restoreSession(h, pending.taskId);
    h.residents.watchRestoredGrants();
    active = fallbackFor(h, sessionsView(h));
    await until(() => active.completed.length, "recovery of the retry");
    assert.equal(store.residentRunIdentityByRequest(store.residentMoveAttempt(run.id, "primary"))?.id, pending.id);
  }
  const retried = await active.fallback.relaunchOnPrimary(run.id);
  assert.ok(retried.ok && retried.result.state === "launched");
  const back = retried.result.run;
  const to = h.registry.getTask(back.taskId)!.sessionId!;
  assert.notEqual(back.id, failed.id);
  assert.equal(store.getResidentRun(failed.id)?.run.launchState, refused ? "launched" : "failed");
  assert.equal(h.registry.sessionControlEnabled(to, "read"), path !== "revoked");
  assert.equal(h.registry.sessionControlEnabled(to), false);
  assert.deepEqual(loopStore.residentGuardrailRuns(back, 0).map(r => r.id),
    [back.id, run.id, launch.result.run.id, ...(refused ? [failed.id] : [])], "only launched attempts spent an opening turn");
  assert.deepEqual(active.submitted, [{ sessionId: to, text: "finish the report" }]);
  assert.equal(active.completed.length, 1);
  assert.equal(h.registry.getTask(run.taskId)?.status, "done");
  h.registry.applyDiscovery([]);
  await h.tasks.sweepMissionSessionClosures();
  const restored = path.endsWith("restart") || path === "interrupted retry";
  assert.deepEqual(h.stopped, restored ? [from] : [primarySession, from]);
  assert.equal(h.registry.getSession(to)?.state, "idle");
  h.residents.endRun(back.id);
  assert.equal(store.residentMoveAttempt(run.id, "primary", true), back.launchRequestId, "a completed takeover stays final");
});

for (const change of ["episode", "conversation", "directory"]) for (const newer of [false, true]) {
  test(`return retains unanswered text after a source ${change} change across restart${newer ? " with a new request" : ""}`, async t => {
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    // An episode change is simulated by rewriting the work-episode row in place. With
    // `managed-session-completion` on (the default) that would strand the session's managed episode
    // on its old incarnation, which no production path does, so the episode case runs with it off.
    if (change === "episode") overrideFeatureFlag(t, "managed-session-completion", false);
    const h = harness();
    const view = sessionsView(h);
    const first = fallbackFor(h, view);
    const run = await onFallback(h);
    const from = h.registry.getTask(run.taskId)!.sessionId!;
    view.deliverHuman(from, "earlier episode only");
    view.endTurn(from, { kind: "exhausted", message: "limit" });
    const original = store.returnedResidentMessage(run.id)!;
    assert.ok(original.sourceEpisode);
    await first.fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();

    const restored = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
    const conversation = change === "conversation" ? `changed-${run.id}` : original.conversation!;
    const directory = change === "directory" ? "/changed" : original.cwd!;
    openDb().prepare("UPDATE sdk_sessions SET agent_session_id = ?, cwd = ? WHERE id = ?").run(conversation, directory, from);
    openDb().prepare("UPDATE session_work_episodes SET agent_session_id = ? WHERE session_id = ?").run(conversation, from);
    restoreSession(restored, run.taskId, conversation, directory);
    const episode = change === "episode" ? `next-${run.id}` : original.sourceEpisode;
    if (change === "episode") openDb().prepare("UPDATE session_work_episodes SET episode_id = ? WHERE session_id = ?").run(episode, from);
    assert.equal(restored.registry.workEpisodeForSession(from)?.episodeId, episode);
    const resumed = sessionsView(restored);
    const second = fallbackFor(restored, resumed);
    if (newer) {
      resumed.deliverHuman(from, "current request");
      resumed.endTurn(from, { kind: "exhausted", message: "limit" });
    }
    restored.probe.blockedUntil = null;
    if (!newer && change !== "episode") {
      // A stale SDK row cannot verify the new identity, even when the
      // registry and work episode already agree on the new conversation.
      openDb().prepare("UPDATE sdk_sessions SET cwd = ? WHERE id = ?").run("/stale", from);
      assert.equal(await second.fallback.returnAtWake(run), false);
      assert.deepEqual(store.returnedResidentMessage(run.id), original);
      assert.equal(store.residentRunIdentityByRequest(`resident-return:${run.id}`), null);
      assert.deepEqual(second.completed, []);
      openDb().prepare("UPDATE sdk_sessions SET cwd = ? WHERE id = ?").run(directory, from);
    }
    assert.equal(await second.fallback.returnAtWake(run), true);
    const back = await second.fallback.relaunchOnPrimary(run.id);
    assert.ok(back.ok && back.result.state === "launched");
    const move = store.residentMove(back.result.run.id)!;
    assert.equal(move.sourceEpisode, episode);
    assert.equal(move.conversation, conversation);
    assert.equal(move.cwd, directory);
    assert.deepEqual(second.submitted.map(item => item.text), newer ? ["current request"] : []);
    assert.equal(second.completed.length, 1);
    assert.equal(store.returnedResidentMessage(run.id), null);
    const row = openDb().prepare("SELECT retained_messages FROM resident_runs WHERE id = ?").get(run.id)!;
    assert.deepEqual(JSON.parse(String(row.retained_messages)), [original]);
  });
}

for (const change of ["conversation", "directory"]) for (const exhausted of [false, true]) {
  test(`stale SDK ${change} preserves earlier text across restart when newer input is ${exhausted ? "exhausted" : "answered"}`, async t => {
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    const h = harness();
    const view = sessionsView(h);
    const first = fallbackFor(h, view);
    const run = await onFallback(h);
    const from = h.registry.getTask(run.taskId)!.sessionId!;
    view.deliverHuman(from, "prior request");
    view.endTurn(from, { kind: "exhausted", message: "limit" });
    const original = store.returnedResidentMessage(run.id)!;
    const conversation = change === "conversation" ? `changed-${run.id}` : original.conversation!;
    const cwd = change === "directory" ? "/changed" : original.cwd!;
    await first.fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();

    // The live session has advanced while the SDK row still names the original identity.
    const live = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
    openDb().prepare("UPDATE session_work_episodes SET agent_session_id = ? WHERE session_id = ?").run(conversation, from);
    restoreSession(live, run.taskId, conversation, cwd);
    assert.equal(live.registry.workEpisodeForSession(from)?.episodeId, original.sourceEpisode);
    const current = sessionsView(live);
    const pending = fallbackFor(live, current);
    current.deliverHuman(from, "new request");
    current.endTurn(from, exhausted ? { kind: "exhausted", message: "limit" } : null);
    const history = () => JSON.parse(String(openDb().prepare("SELECT retained_messages FROM resident_runs WHERE id = ?").get(run.id)!.retained_messages));
    assert.deepEqual(history(), [original]);
    await pending.fallback.stop();
    await live.residents.stop();
    await live.tasks.stop();

    const restored = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
    restoreSession(restored, run.taskId, conversation, cwd);
    assert.equal(restored.registry.workEpisodeForSession(from)?.episodeId, original.sourceEpisode);
    const second = fallbackFor(restored, sessionsView(restored));
    restored.probe.blockedUntil = null;
    assert.equal(await second.fallback.returnAtWake(run), false);
    assert.equal(store.residentRunIdentityByRequest(`resident-return:${run.id}`), null);
    assert.deepEqual(second.completed, []);
    assert.equal(second.submitted.length, 0);
    assert.deepEqual(history(), [original]);
    openDb().prepare("UPDATE sdk_sessions SET agent_session_id = ?, cwd = ? WHERE id = ?").run(conversation, cwd, from);
    assert.ok(await second.fallback.returnAtWake(run));
    assert.ok((await second.fallback.relaunchOnPrimary(run.id)).ok);
    assert.deepEqual(second.submitted.map(item => item.text), exhausted ? ["new request"] : []);
    assert.equal(second.completed.length, 1);
    assert.deepEqual(history(), [original]);
  });
}

for (const path of ["read", "revoked", "interrupted", "changed episode"]) test(`later exhaustion retries a refused fallback takeover with ${path} grant handoff`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  // An episode change is simulated by rewriting the work-episode row in place. With
  // `managed-session-completion` on (the default) that would strand the session's managed episode
  // on its old incarnation, which no production path does, so the episode case runs with it off.
  if (path === "changed episode") overrideFeatureFlag(t, "managed-session-completion", false);
  let h = harness();
  const view = sessionsView(h);
  let active = fallbackFor(h, view);
  const p = profile(h, { authority: { inspectOtherSessions: true } });
  h.clicks.add("trusted");
  const launch = await h.residents.launch(p.id, { requestId: "trusted", repoRoot: REPO }, { mayConsumeControlClick: true });
  assert.ok(launch.ok && launch.result.state === "launched");
  const source = launch.result.run;
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  const start = h.residents.launch.bind(h.residents);
  h.residents.launch = async (...args) => {
    const result = await start(...args);
    assert.ok(result.ok && result.result.state === "launched");
    h.applied.delete(h.registry.getTask(result.result.run.taskId)!.sessionId!);
    return result;
  };
  const exhaust = () => view.endTurn(from, { kind: "exhausted", message: "limit" });
  view.deliverHuman(from, "keep this");
  exhaust();
  assert.ok("refused" in await active.fallback.relaunchOnFallback(source.id, "limit"));
  const cancelled = store.residentRunIdentityByRequest(residentFallbackRequestId(source.id))!;
  assert.ok(store.getResidentRun(cancelled.id)?.run.endedAt);
  assert.ok(h.registry.sessionControlEnabled(from, "read"));
  assert.equal(store.returnedResidentMessage(source.id)?.message, "keep this");
  h.residents.launch = start;
  assert.ok("refused" in await active.fallback.relaunchOnFallback(source.id, "replay"));
  assert.deepEqual(active.completed, []);
  if (path === "revoked") {
    h.residents.sessionControlRevoked(from);
    h.registry.setSessionControlEnabled(from, false);
    view.deliverHuman(from, "updated request");
  }
  if (path === "interrupted") view.overrides.set(from, { openQuestions: 1 });
  if (path === "changed episode") {
    openDb().prepare("UPDATE session_work_episodes SET episode_id = ? WHERE session_id = ?").run(`next-${source.id}`, from);
  }
  exhaust();
  if (path === "read") exhaust(); // Duplicate notification during the probe.
  const retry = await active.fallback.relaunchOnFallback(source.id, "join");
  assert.ok(retry.ok && retry.result.state === "launched");
  const target = retry.result.run;
  assert.notEqual(target.id, cancelled.id);
  if (path === "interrupted") {
    assert.deepEqual(active.submitted, []);
    assert.equal(h.registry.getTask(source.taskId)?.status, "running");
    await active.fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();
    h = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
    restoreSession(h, source.taskId);
    restoreSession(h, target.taskId);
    h.residents.watchRestoredGrants();
    active = fallbackFor(h, sessionsView(h));
    await until(() => active.submitted.length, "the interrupted retry to settle");
  }
  const to = h.registry.getTask(target.taskId)!.sessionId!;
  const replay = await active.fallback.relaunchOnFallback(source.id, "replay");
  assert.ok(replay.ok && replay.result.run.id === target.id);
  assert.equal(h.registry.sessionControlEnabled(to, "read"), path !== "revoked" && path !== "changed episode");
  assert.equal(h.registry.sessionControlEnabled(to), false);
  assert.equal(active.completed.length, 1);
  assert.deepEqual(active.submitted, path === "changed episode" ? [] : [{ sessionId: to, text: path === "revoked" ? "updated request" : "keep this" }]);
  h.registry.applyDiscovery([]);
  await h.tasks.sweepMissionSessionClosures();
  assert.deepEqual(h.stopped, [from]);
  assert.equal(h.registry.getSession(to)?.state, "idle");
});

test("live outbox recovery queues once before allowing a later return to primary", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const delivered: string[] = [];
  const queue = new PendingTurnManager(h.registry, {
    ...unexpectedActiveSdkDelivery,
    sendWhenIdle: async (_id, turn, beforeSend) => {
      const blocker = beforeSend?.();
      if (blocker) throw new Error(blocker);
      delivered.push(turn.text);
      return "started";
    },
  }, { idleSettleMs: 0 });
  t.after(() => queue.stop());
  const { fallback, submitted } = fallbackFor(h, view, true, {
    submit: (id, text, join, runId) => queue.submitResidentHandoff(id, text, join, runId),
  });
  const primary = await launched(h, profile(h).id, "live-recovery");
  const moved = await fallback.relaunchOnFallback(primary.id, "limit", "retry here");
  assert.ok(moved.ok && moved.result.state === "launched");
  const run = moved.result.run;
  const to = h.registry.getTask(run.taskId)!.sessionId!;
  const key = noteKeyFor(h.registry.getSession(to)!);
  assert.equal(store.residentMove(run.id)?.message, "retry here");
  assert.deepEqual(listPendingTurns(key), []);
  queue.start();
  const wake = () => fallback.returnAtWake(run);
  assert.deepEqual(await Promise.all([wake(), wake()]), [false, false]);
  assert.deepEqual(listPendingTurns(key).map(row => row.text), ["retry here"]);
  assert.equal(store.residentMove(run.id)?.queued, true);
  assert.equal(h.registry.getTask(run.taskId)?.status, "running");
  assert.equal(store.residentRunIdentityByRequest(`resident-return:${run.id}`), null);
  h.registry.applyDriverEvent(to, { kind: "state", state: "idle", activity: null });
  await until(() => delivered.length && !listPendingTurns(key).length, "the fake driver to accept the recovered turn");
  assert.deepEqual(delivered, ["retry here"]);
  view.endTurn(to, null);
  assert.equal(await wake(), true);
  assert.equal(h.registry.getTask(run.taskId)?.status, "done");
  assert.equal(submitted.length, 2, "one rejected submission and one accepted row");
});

for (const path of ["available", "superseded", "changed episode", "stopped"]) test(`live outbox recovery on timer when ${path}`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 600_000 });
  const view = sessionsView(h);
  let available = false;
  const { fallback, submitted } = fallbackFor(h, view, true, {
    submit: (id, text, joinQueue) => {
      if (!available) return { ok: false, error: "temporarily unavailable" };
      createPendingTurn({ id: `recovered-${id}`, noteKey: id, text, now: Date.now(), joinQueue });
      return { ok: true };
    },
  });
  const primary = await launched(h, profile(h).id, "timer-recovery");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const moved = await fallback.relaunchOnFallback(primary.id, "limit", "saved text");
  assert.ok(moved.ok && moved.result.state === "launched");
  const run = moved.result.run;
  const to = h.registry.getTask(run.taskId)!.sessionId!;
  assert.equal(store.residentMove(run.id)?.message, "saved text");
  if (path === "superseded") view.deliverHuman(to, "newer request");
  if (path === "changed episode") openDb().prepare("UPDATE session_work_episodes SET episode_id = ? WHERE session_id = ?").run(`changed-${run.id}`, to);
  if (path === "stopped") await fallback.stop();
  if (path === "available") {
    t.mock.timers.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(submitted.length, 2, "a continued refusal leaves the handoff pending");
    assert.equal(store.residentMove(run.id)?.message, "saved text");
  }
  available = true;
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(listPendingTurns(to).map(row => row.text), path === "available" ? ["saved text"] : []);
  assert.equal(submitted.length, path === "available" ? 3 : 1);
  if (path === "changed episode") assert.equal(store.residentMove(run.id)?.retained, true);
  if (path === "stopped") assert.equal(store.residentMove(run.id)?.message, "saved text");
});

for (const direction of ["fallback", "return"]) for (const decision of ["pause", "resume"]) {
  test(`failed ${direction} after operator ${decision} returns the bound request before settlement and retries once`, async t => {
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    const h = harness();
    h.probe.blockedUntil = Date.now() + 60_000;
    const p = profile(h, { authority: { inspectOtherSessions: true } });
    h.clicks.add("trusted");
    const launch = await h.residents.launch(p.id, { requestId: "trusted", repoRoot: REPO }, { mayConsumeControlClick: true });
    assert.ok(launch.ok && launch.result.state === "launched");
    const source = direction === "fallback" ? launch.result.run : await moveToFallback(h, launch.result.run.id);
    const from = h.registry.getTask(source.taskId)!.sessionId!;
    const view = sessionsView(h);
    const first = fallbackFor(h, view);
    if (direction === "return") {
      view.deliverHuman(from, "keep this");
      view.endTurn(from, { kind: "exhausted", message: "limit" });
    }
    h.refuseDispatch.add(direction === "fallback" ? "codex" : "claude");
    let reservation: ReturnType<typeof store.residentMove> = null;
    h.probe.beforeDispatchFailure = id => {
      reservation = store.residentMove(store.residentRunForTask(id)!.run.id);
      if (decision === "pause") loopStore.pauseResident(source.id, RESIDENT_OPERATOR_PAUSE_REASON);
      else loopStore.resumeResident(source.id, false, null, Date.now());
    };
    const start = h.residents.launch.bind(h.residents);
    let beforeSettlement: ReturnType<typeof store.returnedResidentMessage> = null;
    h.residents.launch = async (...args) => {
      const result = await start(...args);
      beforeSettlement = store.returnedResidentMessage(source.id);
      return result;
    };
    const failure = direction === "fallback" ? await first.fallback.relaunchOnFallback(source.id, "limit", "keep this")
      : await first.fallback.relaunchOnPrimary(source.id);
    assert.ok("result" in failure && failure.result.state === "failed");
    const failed = failure.result.run;
    assert.ok(reservation);
    assert.ok(beforeSettlement, "the failure transaction must return the request before fallback settlement");
    assert.equal(store.residentMove(failed.id)?.message, undefined);
    assert.equal(store.returnedResidentMessage(source.id)?.message, "keep this");
    assert.equal(store.getResidentRun(source.id)!.run.pauseReason, decision === "pause" ? RESIDENT_OPERATOR_PAUSE_REASON : null);
    assert.deepEqual([first.submitted, first.completed, h.stopped], [[], [], []]);
    await first.fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();
    if (decision === "pause") {
      // Simulate an older daemon that recorded failure and stopped before returning the message.
      openDb().prepare("UPDATE resident_runs SET returned_message = NULL WHERE id = ?").run(source.id);
      openDb().prepare("UPDATE resident_runs SET handoff = ? WHERE id = ?").run(JSON.stringify(reservation), failed.id);
    }
    const restored = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
    restoreSession(restored, source.taskId);
    restored.residents.watchRestoredGrants();
    const resumed = sessionsView(restored);
    const second = fallbackFor(restored, resumed);
    const replay = () => direction === "fallback" ? second.fallback.relaunchOnFallback(source.id, "limit")
      : second.fallback.relaunchOnPrimary(source.id);
    const prior = await replay();
    assert.ok("result" in prior && prior.result.run.id === failed.id);
    assert.deepEqual(store.returnedResidentMessage(source.id), beforeSettlement);
    assert.equal(store.residentMove(failed.id)?.message, undefined);
    assert.equal(store.getResidentRun(source.id)!.run.pauseReason, decision === "pause" ? RESIDENT_OPERATOR_PAUSE_REASON : null);
    assert.ok(restored.registry.sessionControlEnabled(from, "read"));
    assert.deepEqual([second.submitted, second.completed, restored.stopped], [[], [], []]);
    if (decision === "pause") loopStore.resumeResident(source.id, false, null, Date.now());
    restored.probe.blockedUntil = null;
    if (direction === "fallback") resumed.endTurn(from, { kind: "exhausted", message: "limit again" });
    else assert.ok(await second.fallback.returnAtWake(store.getResidentRun(source.id)!.run));
    const retry = await replay();
    assert.ok(retry.ok && retry.result.state === "launched");
    assert.notEqual(retry.result.run.id, failed.id);
    const to = restored.registry.getTask(retry.result.run.taskId)!.sessionId!;
    assert.ok(restored.registry.sessionControlEnabled(to, "read"));
    assert.ok(!restored.registry.sessionControlEnabled(to, "control"));
    await replay();
    assert.deepEqual(second.submitted, [{ sessionId: to, text: "keep this" }]);
    assert.equal(second.completed.length, 1);
  });
}

for (const direction of ["fallback", "return"]) for (const path of [
  "live", "restart", "resumed", "ended after pause", "ended after resume", "ended before restart",
]) {
  test(`changed predecessor pause cancels ${direction} takeover on ${path} without losing the request`, async t => {
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    const resumed = path === "resumed" || path === "ended after resume";
    const interrupted = path === "restart" || path === "ended before restart";
    let h = harness();
    h.probe.blockedUntil = Date.now() + 60_000;
    const p = profile(h, { authority: { inspectOtherSessions: true } });
    h.clicks.add("trusted");
    const launch = await h.residents.launch(p.id, { requestId: "trusted", repoRoot: REPO }, { mayConsumeControlClick: true });
    assert.ok(launch.ok && launch.result.state === "launched");
    const source = direction === "fallback" ? launch.result.run : await moveToFallback(h, launch.result.run.id);
    const from = h.registry.getTask(source.taskId)!.sessionId!;
    let view = sessionsView(h);
    let active = fallbackFor(h, view);
    if (direction === "return") {
      view.deliverHuman(from, "keep this");
      view.endTurn(from, { kind: "exhausted", message: "limit" });
    }
    let returnedBeforeSettlement: string | undefined;
    const launchTask = h.residents.launch.bind(h.residents);
    h.residents.launch = async (...args) => {
      const result = await launchTask(...args);
      assert.ok(result.ok && result.result.state === "launched");
      assert.equal(store.residentMove(result.result.run.id)?.message, "keep this");
      if (interrupted) view.overrides.set(from, { openQuestions: 1 });
      else if (resumed) loopStore.resumeResident(source.id, false, null, Date.now());
      else loopStore.pauseResident(source.id, RESIDENT_OPERATOR_PAUSE_REASON);
      if (path === "ended after pause" || path === "ended after resume") {
        // The manager ends this residency independently, before settlement.
        h.residents.endRun(result.result.run.id);
        returnedBeforeSettlement = store.returnedResidentMessage(source.id)?.message;
      }
      return result;
    };
    const move = (text?: string) => direction === "fallback" ? active.fallback.relaunchOnFallback(source.id, "limit", text)
      : active.fallback.relaunchOnPrimary(source.id);
    const result = await move("keep this");
    if (path.startsWith("ended after")) assert.equal(returnedBeforeSettlement, "keep this");
    const request = direction === "fallback" ? residentFallbackRequestId(source.id) : `resident-return:${source.id}`;
    const target = store.residentRunIdentityByRequest(request)!;
    const to = h.registry.getTask(target.taskId)!.sessionId!;
    const restart = async (interrupt = false) => {
      await active.fallback.stop();
      if (interrupt) {
        loopStore.pauseResident(source.id, RESIDENT_OPERATOR_PAUSE_REASON);
        if (path === "ended before restart") {
          // An older daemon recorded the end without returning the held text.
          openDb().prepare("UPDATE resident_runs SET ended_at = ?, loop_state = 'ended' WHERE id = ?").run(Date.now(), target.id);
        }
      }
      await h.residents.stop();
      await h.tasks.stop();
      h = harness(h.probe);
      restoreSession(h, source.taskId);
      restoreSession(h, target.taskId);
      h.residents.watchRestoredGrants();
      view = sessionsView(h);
      active = fallbackFor(h, view);
    };
    if (interrupted) {
      assert.ok(result.ok);
      await restart(true);
    } else assert.ok("refused" in result);
    const ended = store.getResidentRun(target.id)!.run.endedAt;
    assert.ok(ended);
    assert.equal(store.returnedResidentMessage(source.id)?.message, "keep this", "recovery precedes replay");
    for (let pass = 0; pass < 2; pass++) {
      assert.ok("refused" in await move());
      assert.equal(store.getResidentRun(target.id)!.run.endedAt, ended);
      const current = store.getResidentRun(source.id)!.run;
      assert.equal(current.endedAt, null);
      assert.equal(current.pauseReason, resumed ? null : RESIDENT_OPERATOR_PAUSE_REASON);
      assert.equal(store.returnedResidentMessage(source.id)?.message, "keep this");
      assert.equal(store.residentMove(target.id)?.message, undefined);
      assert.ok(!store.residentMove(target.id)?.settled);
      assert.ok(h.registry.sessionControlEnabled(from, "read"));
      assert.ok(!h.registry.sessionControlEnabled(from, "control"));
      assert.ok(!h.registry.sessionControlEnabled(to, "read"));
      for (const taskId of [source.taskId, target.taskId]) assert.equal(h.registry.getTask(taskId)?.status, "running");
      assert.deepEqual([active.completed, active.submitted, h.stopped], [[], [], []]);
      if (!pass) await restart();
    }
    // Only a later eligible trigger may use the returned request.
    if (!resumed) loopStore.resumeResident(source.id, false, null, Date.now());
    h.probe.blockedUntil = null;
    if (direction === "fallback") view.endTurn(from, { kind: "exhausted", message: "limit again" });
    else assert.ok(await active.fallback.returnAtWake(store.getResidentRun(source.id)!.run));
    const retry = await move();
    assert.ok(retry.ok && retry.result.state === "launched");
    assert.notEqual(retry.result.run.id, target.id);
    const next = h.registry.getTask(retry.result.run.taskId)!.sessionId!;
    assert.ok(h.registry.sessionControlEnabled(next, "read"));
    assert.ok(!h.registry.sessionControlEnabled(next, "control"));
    assert.deepEqual(active.submitted, [{ sessionId: next, text: "keep this" }]);
    assert.equal(active.completed.length, 1);
    assert.equal(h.registry.getTask(target.taskId)?.status, "running");
  });
}

for (const path of ["live", "restart"]) test(`independently ended predecessor retires only the pending residency on ${path}`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  let h = harness();
  const view = sessionsView(h);
  let active = fallbackFor(h, view);
  const p = profile(h, { authority: { inspectOtherSessions: true } });
  h.clicks.add("trusted");
  const launch = await h.residents.launch(p.id, { requestId: "trusted", repoRoot: REPO }, { mayConsumeControlClick: true });
  assert.ok(launch.ok && launch.result.state === "launched");
  const source = launch.result.run;
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  assert.ok(h.registry.sessionControlEnabled(from, "read"));
  view.overrides.set(from, { openQuestions: 1 });
  const attempt = await active.fallback.relaunchOnFallback(source.id, "limit", "keep this");
  assert.ok(attempt.ok);
  const target = attempt.result.run;
  const to = h.registry.getTask(target.taskId)!.sessionId!;
  assert.equal(store.getResidentRun(target.id)?.run.endedAt, null);
  if (path === "restart") await active.fallback.stop();
  h.residents.endRun(source.id);
  if (path === "restart") {
    await h.residents.stop();
    await h.tasks.stop();
    h = harness();
    restoreSession(h, target.taskId);
    h.residents.watchRestoredGrants();
    active = fallbackFor(h, sessionsView(h));
  }
  await until(() => store.getResidentRun(target.id)?.run.endedAt, "orphan retirement");
  const link = store.residentMove(target.id)!;
  assert.equal(link.message, "keep this");
  assert.ok(!link.settled && !link.queued);
  assert.equal(h.registry.sessionControlEnabled(to, "read"), false);
  assert.equal(h.registry.getTask(target.taskId)?.status, "running");
  assert.equal(h.registry.getSession(to)?.state, "idle");
  assert.deepEqual(active.completed, []);
  assert.deepEqual(active.submitted, []);
  assert.deepEqual(h.stopped, []);
});

for (const change of ["conversation", "directory", "episode", "turn", "none"]) test(`late human delivery checks the exhausted source after reservation with change: ${change}`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const active = fallbackFor(h, view);
  const source = await launched(h, profile(h).id, "before");
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  view.sending(from, change === "turn" ? "other" : "request");
  view.endTurn(from, { kind: "exhausted", message: "limit" });
  const attempt = await active.fallback.relaunchOnFallback(source.id, "limit");
  assert.ok(attempt.ok);
  const target = attempt.result.run;
  assert.ok(!store.residentMove(target.id)?.settled);
  view.overrides.delete(from);
  if (change === "conversation") view.overrides.set(from, { agentSessionId: "new" });
  if (change === "directory") view.overrides.set(from, { cwd: "/different" });
  if (change === "episode") openDb().prepare("UPDATE session_work_episodes SET episode_id = ? WHERE session_id = ?").run("different", from);
  view.deliverHuman(from, "request");
  const valid = change === "none";
  assert.equal(store.residentMove(target.id)?.message, valid ? "request" : undefined);
  if (!valid) assert.equal((active.fallback as unknown as { unanswered: Map<string, string> }).unanswered.get(from), "request");
  await until(() => store.getResidentRun(target.id)?.run.endedAt || store.residentMove(target.id)?.settled, "handoff resolution");
  assert.deepEqual(active.submitted.map(row => row.text), valid ? ["request"] : []);
  if (!valid && change !== "turn") assert.equal(h.registry.getTask(source.taskId)?.status, "running");
});

for (const path of ["confirmed before restart", "marked sent", "newer input", "retried", "changed episode", "changed conversation", "changed directory"]) test(`restart during exhausted delivery: ${path}`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const db = await import("../src/server/db.ts");
  const h = harness();
  const view = sessionsView(h);
  const first = fallbackFor(h, view);
  const source = await launched(h, profile(h).id, "late-restart");
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  const key = noteKeyFor(h.registry.getSession(from)!);
  const row = createPendingTurn({ id: `sending-${source.id}`, noteKey: key, text: "finish the request", now: Date.now(),
    operatorTarget: { sessionId: from, residentTaskId: source.taskId } });
  const original = h.registry.getSession(from)!;
  const episode = h.registry.workEpisodeForSession(from)!.episodeId;
  const claim = db.claimNextPendingTurn(key, Date.now(), row)!;
  view.overrides.set(from, { pendingTurns: [claim] });
  view.endTurn(from, { kind: "exhausted", message: "limit" });
  const attempt = await first.fallback.relaunchOnFallback(source.id, "limit");
  assert.ok(attempt.ok);
  const target = attempt.result.run;
  const to = h.registry.getTask(target.taskId)!.sessionId!;
  assert.ok(!store.residentMove(target.id)?.settled);
  if (path === "confirmed before restart") {
    assert.equal(db.retireDeliveredPendingTurnKey(row.id, claim.revision, Date.now(), null, from), key);
  }
  await first.fallback.stop();
  await h.residents.stop();
  await h.tasks.stop();
  const restored = harness();
  restoreSession(restored, source.taskId);
  restoreSession(restored, target.taskId);
  db.recoverSendingPendingTurns(Date.now());
  const resumed = sessionsView(restored);
  // The restored session view can still be empty when recovery starts.
  const second = fallbackFor(restored, resumed);
  if (path !== "confirmed before restart") {
    await until(() => (second.fallback as unknown as { retries: Map<string, unknown> }).retries.has(source.id), "durable outbox wait");
    const uncertain = listPendingTurns(key)[0]!;
    assert.equal(uncertain.state, "uncertain");
    assert.deepEqual(second.submitted, []);
    assert.equal(store.returnedResidentMessage(source.id), null);
    if (path === "newer input") createPendingTurn({ id: "new", noteKey: noteKeyFor(restored.registry.getSession(to)!),
      text: "replacement request", now: Date.now(), operatorTarget: { sessionId: to, residentTaskId: target.taskId } });
    if (path === "changed episode") openDb().prepare("UPDATE session_work_episodes SET episode_id = ? WHERE session_id = ?").run("other", from);
    if (path === "changed conversation") {
      openDb().prepare("UPDATE sdk_sessions SET agent_session_id = ? WHERE id = ?").run("different", from);
      openDb().prepare("UPDATE session_work_episodes SET agent_session_id = ? WHERE session_id = ?").run("different", from);
      resumed.overrides.set(from, { agentSessionId: "different" });
    }
    if (path === "changed directory") {
      openDb().prepare("UPDATE sdk_sessions SET cwd = ? WHERE id = ?").run("/different", from);
      resumed.overrides.set(from, { cwd: "/different" });
    }
    if (path === "retried") {
      const retry = db.retryPendingTurn(row.id, uncertain.revision, Date.now())!;
      const next = db.claimNextPendingTurn(key, Date.now(), retry)!;
      assert.equal(db.retireDeliveredPendingTurnKey(row.id, next.revision, Date.now(), null, from), key);
    } else {
      assert.ok(db.resolveUncertainPendingTurn(row.id, uncertain.revision));
      assert.equal(db.resolveUncertainPendingTurn(row.id, uncertain.revision), false);
    }
  }
  const changed = path.startsWith("changed ");
  const history = () => JSON.parse(String(openDb().prepare("SELECT retained_messages FROM resident_runs WHERE id = ?")
    .get(source.id)!.retained_messages ?? "[]"));
  const retained = changed ? [{ sourceId: source.id, sessionId: from, conversation: key, cwd: original.cwd,
    sourceEpisode: episode, turnId: row.id, message: row.text }] : [];
  assert.deepEqual(history(), retained);
  await until(() => store.getResidentRun(target.id)?.run.endedAt || store.residentMove(target.id)?.settled, "recovered handoff");
  const expected = path === "confirmed before restart" || path === "marked sent";
  assert.deepEqual(second.submitted, expected ? [{ sessionId: to, text: row.text }] : []);
  assert.equal(second.completed.length, changed ? 0 : 1);
  assert.equal(store.returnedResidentMessage(source.id), null);
  assert.equal(!!store.residentMove(target.id)?.queued, expected);
  assert.deepEqual(history(), retained);
});

test("late exhausted delivery cannot displace a newer request or reappear in a changed episode", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const db = await import("../src/server/db.ts");
  const h = harness();
  const view = sessionsView(h);
  const active = fallbackFor(h, view);
  const source = await launched(h, profile(h).id, "late-identity");
  const sessionId = h.registry.getTask(source.taskId)!.sessionId!;
  const { cwd, agentSessionId } = h.registry.getSession(sessionId)!;
  const binding = { sessionId, conversation: agentSessionId, cwd, sourceEpisode: h.registry.workEpisodeForSession(sessionId)!.episodeId };
  const row = createPendingTurn({ id: "t-original", noteKey: agentSessionId!, text: "original", now: Date.now(),
    operatorTarget: { sessionId, residentTaskId: source.taskId } });
  const claim = db.claimNextPendingTurn(row.noteKey, Date.now(), row)!;
  assert.ok(store.bindExhaustedTurn(source.id, binding, claim));
  openDb().prepare("UPDATE session_work_episodes SET episode_id = ? WHERE session_id = ?").run("new", sessionId);
  const newer = { ...binding, sourceEpisode: "new", message: "newer" };
  store.holdResidentMessage(source.id, newer);
  const confirm = () => db.retireDeliveredPendingTurnKey(row.id, claim.revision, Date.now(), null, sessionId);
  openDb().exec(`CREATE TEMP TRIGGER refuse_retention BEFORE UPDATE OF retained_messages ON resident_runs
    BEGIN SELECT RAISE(IGNORE); END`);
  try {
    assert.throws(confirm, /Cannot retain exhausted request/);
    assert.equal(listPendingTurns(row.noteKey)[0]?.state, "sending");
  } finally {
    openDb().exec("DROP TRIGGER refuse_retention");
  }
  assert.equal(confirm(), row.noteKey);
  assert.equal(confirm(), null);
  view.deliverHuman(sessionId, row.text);
  assert.deepEqual(store.returnedResidentMessage(source.id), newer);
  assert.deepEqual(JSON.parse(String(openDb().prepare("SELECT retained_messages FROM resident_runs WHERE id = ?")
    .get(source.id)!.retained_messages)), [{ ...binding, sourceId: source.id, turnId: row.id, message: row.text }]);
  const result = await active.fallback.relaunchOnFallback(source.id, "limit");
  assert.ok(result.ok);
  assert.deepEqual(active.submitted.map(item => item.text), ["newer"]);
});

for (const cap of ["iteration", "spend", "below"]) test(`refused takeover counts once toward the chain's limits: ${cap}`, async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const active = fallbackFor(h, view);
  const p = profile(h, { loop: { enabled: true, iterationCap: cap === "iteration" ? 2 : 4, spendCapUsd: 1 } });
  const source = await launched(h, p.id, "start");
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  const start = h.residents.launch.bind(h.residents);
  h.residents.launch = async (...args) => {
    const result = await start(...args);
    assert.ok(result.ok && result.result.state === "launched");
    const to = h.registry.getTask(result.result.run.taskId)!.sessionId!;
    h.applied.delete(to);
    openDb().prepare(`INSERT INTO usage_ledger (note_key, session_id, agent, model_id, window_end_ns, ts, spend_kind, cost_usd, cost_known)
      VALUES (?, ?, 'codex', '', ?, ?, 'session', ?, 1)`).run(to, to, to, Date.now(), cap === "spend" ? 1 : 0.6);
    return result;
  };
  assert.ok("refused" in await active.fallback.relaunchOnFallback(source.id, "limit"));
  const cancelled = store.residentRunIdentityByRequest(residentFallbackRequestId(source.id))!;
  assert.ok(store.getResidentRun(cancelled.id)?.run.endedAt);
  h.residents.launch = start;
  assert.ok("refused" in await active.fallback.relaunchOnFallback(source.id, "replay"));
  const members = (run: typeof source) => loopStore.residentGuardrailRuns(run, Date.now() - 86_400_000).map(member => member.id);
  assert.deepEqual(members(source), [source.id, cancelled.id]);
  const refusal = loopStore.residentGuardrail(source, Date.now());
  view.endTurn(from, { kind: "exhausted", message: "limit again" });
  const result = await active.fallback.relaunchOnFallback(source.id, "limit again");
  if (cap === "below") {
    assert.equal(refusal, null);
    assert.ok(result.ok);
    assert.deepEqual(members(result.result.run), [result.result.run.id, source.id, cancelled.id]);
    assert.equal(loopStore.residentGuardrail(result.result.run, Date.now()), null);
  } else {
    assert.match(refusal ?? "", cap === "iteration" ? /^Iteration/ : /^Spend/);
    assert.ok("refused" in result);
    assert.equal(store.residentMoveAttempt(source.id, "fallback"), residentFallbackRequestId(source.id));
    assert.deepEqual(active.completed, []);
  }
});

for (const direction of ["fallback", "return"]) for (const failure of ["dispatch failure", "cancelled takeover"]) {
  test(`changed conversation preserves both exhausted requests on ${direction} ${failure}`, async t => {
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    const h = harness();
    h.probe.blockedUntil = Date.now() + 60_000;
    const source = direction === "fallback" ? await launched(h, profile(h).id, "initial") : await onFallback(h);
    const from = h.registry.getTask(source.taskId)!.sessionId!;
    const view = sessionsView(h);
    const first = fallbackFor(h, view);
    const original = {
      sessionId: from, sourceEpisode: h.registry.workEpisodeForSession(from)!.episodeId,
      conversation: h.registry.getSession(from)!.agentSessionId, cwd: h.registry.getSession(from)!.cwd, message: "older",
    };
    const current = { ...original, conversation: `changed-${source.id}`, message: "newer" };
    const history = () => JSON.parse(String(openDb().prepare("SELECT retained_messages FROM resident_runs WHERE id = ?").get(source.id)!.retained_messages));
    const exhaust = (text: string) => {
      view.deliverHuman(from, text);
      view.endTurn(from, { kind: "exhausted", message: "limit" });
    };
    const changeConversation = () => {
      view.overrides.set(from, { agentSessionId: current.conversation });
      exhaust(current.message);
    };
    if (failure === "dispatch failure") {
      h.refuseDispatch.add(direction === "fallback" ? "codex" : "claude");
      h.probe.beforeDispatchFailure = changeConversation;
    } else {
      const launch = h.residents.launch.bind(h.residents);
      h.residents.launch = async (...args) => {
        const result = await launch(...args);
        changeConversation();
        return result;
      };
    }
    exhaust(original.message);
    const result = direction === "fallback" ? await first.fallback.relaunchOnFallback(source.id, "join")
      : await first.fallback.relaunchOnPrimary(source.id);
    if (failure === "dispatch failure") assert.ok("result" in result && result.result.state === "failed");
    else assert.ok("refused" in result);
    const request = direction === "fallback" ? residentFallbackRequestId(source.id) : `resident-return:${source.id}`;
    const attempted = store.residentRunIdentityByRequest(request)!;
    assert.deepEqual(store.returnedResidentMessage(source.id), current);
    assert.deepEqual(history(), [original]);
    assert.equal(store.residentMove(attempted.id)?.message, undefined);
    assert.deepEqual([first.completed, first.submitted, h.stopped], [[], [], []]);
    await first.fallback.stop();
    await h.residents.stop();
    await h.tasks.stop();

    const restored = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
    openDb().prepare("UPDATE session_work_episodes SET agent_session_id = ? WHERE session_id = ?").run(current.conversation, from);
    restoreSession(restored, source.taskId, current.conversation, current.cwd!);
    const resumed = sessionsView(restored);
    const second = fallbackFor(restored, resumed);
    const replay = () => direction === "fallback" ? second.fallback.relaunchOnFallback(source.id, "replay")
      : second.fallback.relaunchOnPrimary(source.id);
    await replay();
    assert.deepEqual(history(), [original]);
    assert.deepEqual(store.returnedResidentMessage(source.id), current);
    assert.deepEqual(second.submitted, []);
    openDb().prepare("UPDATE sdk_sessions SET agent_session_id = ? WHERE id = ?").run(current.conversation, from);
    restored.probe.blockedUntil = null;
    if (direction === "fallback") resumed.endTurn(from, { kind: "exhausted", message: "limit again" });
    else assert.ok(await second.fallback.returnAtWake(source));
    const retry = await replay();
    assert.ok(retry.ok && retry.result.state === "launched", JSON.stringify(retry));
    const next = retry.result.run;
    assert.notEqual(next.id, attempted.id);
    assert.equal(store.residentMove(next.id)?.conversation, current.conversation);
    await replay();
    assert.deepEqual(second.submitted, [{ sessionId: restored.registry.getTask(next.taskId)!.sessionId, text: current.message }]);
    assert.equal(second.completed.length, 1);
    assert.equal(store.returnedResidentMessage(source.id), null);
    assert.deepEqual(history(), [original]);
  });
}

for (const direction of ["fallback", "return"]) for (const path of ["live", "restart", "superseded"]) {
  test(`newer exhausted request wins over an occupied ${direction} reservation (${path})`, async t => {
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    let h = harness();
    h.probe.blockedUntil = Date.now() + 60_000;
    const source = direction === "fallback" ? await launched(h, profile(h).id, "initial") : await onFallback(h);
    const from = h.registry.getTask(source.taskId)!.sessionId!;
    const view = sessionsView(h);
    let active = fallbackFor(h, view);
    const exhaust = () => view.endTurn(from, { kind: "exhausted", message: "limit" });
    const launch = h.residents.launch.bind(h.residents);
    h.residents.launch = async (...args) => {
      const result = await launch(...args);
      assert.ok(result.ok && result.result.state === "launched");
      const target = result.result.run;
      assert.equal(store.residentMove(target.id)?.message, "older");
      view.deliverHuman(from, "newer");
      // An earlier request occupies the reservation again before the already
      // delivered turn exhausts. There is no outstanding outbox claim.
      assert.ok(store.holdLateMoveMessage(target.id, "older"));
      exhaust();
      assert.equal(store.returnedResidentMessage(source.id)?.message, "newer");
      assert.equal(store.returnedResidentMessage(source.id)?.turnId, undefined);
      if (path === "restart") view.overrides.set(from, { openQuestions: 1 });
      if (path === "superseded") view.deliverHuman(h.registry.getTask(target.taskId)!.sessionId!, "replacement input");
      return result;
    };
    view.deliverHuman(from, "older");
    exhaust();
    const move = () => direction === "fallback" ? active.fallback.relaunchOnFallback(source.id, "join")
      : active.fallback.relaunchOnPrimary(source.id);
    const result = await move();
    assert.ok(result.ok);
    const target = result.result.run;
    if (path === "restart") {
      assert.deepEqual(active.submitted, []);
      assert.equal(store.residentMove(target.id)?.message, "older");
      await active.fallback.stop();
      await h.residents.stop();
      await h.tasks.stop();
      h = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
      restoreSession(h, source.taskId);
      restoreSession(h, target.taskId);
      active = fallbackFor(h, sessionsView(h));
      await until(() => active.completed.length, "takeover after restart");
    }
    await move();
    assert.deepEqual(active.submitted, path === "superseded" ? [] : [
      { sessionId: h.registry.getTask(target.taskId)!.sessionId, text: "newer" },
    ]);
    assert.equal(active.completed.length, 1);
    assert.equal(store.returnedResidentMessage(source.id), null);
    assert.equal(store.residentMove(target.id)?.message, undefined);
  });
}

for (const path of ["takeover", "dispatch failure", "restart", "refused", "before reservation", "late delivery", "confirmed", "confirmed refusal", "superseded"]) {
  test(`newer predecessor request exhausts during fallback launch: ${path}`, async t => {
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    let h = harness();
    const view = sessionsView(h);
    let active = fallbackFor(h, view);
    const source = await launched(h, profile(h).id, "overlapping-turns");
    const from = h.registry.getTask(source.taskId)!.sessionId!;
    const exhaust = () => view.endTurn(from, { kind: "exhausted", message: "limit" });
    const newerTurn = () => {
      if (path === "late delivery") {
        view.sending(from, "newer");
        exhaust();
        view.overrides.delete(from);
      }
      view.deliverHuman(from, "newer");
      if (path !== "late delivery") exhaust();
    };
    const duringDispatch = path === "takeover" || path === "dispatch failure";
    let dispatchState: string | undefined;
    if (duringDispatch) {
      if (path === "dispatch failure") h.refuseDispatch.add("codex");
      const dispatcher = (h.tasks as unknown as { dispatcher: { dispatch(id: string): Promise<void> } }).dispatcher;
      const dispatch = dispatcher.dispatch.bind(dispatcher);
      dispatcher.dispatch = async id => {
        dispatchState = store.residentRunIdentityByRequest(residentFallbackRequestId(source.id))?.launchState;
        newerTurn();
        await dispatch(id);
      };
    }
    const launch = h.residents.launch.bind(h.residents);
    let launches = 0;
    h.residents.launch = async (...args) => {
      launches++;
      if (path === "before reservation") newerTurn();
      const outcome = await launch(...args);
      if (!duringDispatch && path !== "before reservation") {
        assert.ok(outcome.ok && outcome.result.state === "launched");
        const target = outcome.result.run;
        assert.equal(store.residentMove(target.id)?.message, "older");
        if (path.startsWith("confirmed")) {
          const db = await import("../src/server/db.ts");
          const key = noteKeyFor(h.registry.getSession(from)!);
          const row = createPendingTurn({ id: `during-${source.id}`, noteKey: key, text: "newer", now: Date.now(),
            operatorTarget: { sessionId: from, residentTaskId: source.taskId } });
          const claim = db.claimNextPendingTurn(key, Date.now(), row)!;
          view.overrides.set(from, { pendingTurns: [claim] });
          exhaust();
          assert.equal(db.retireDeliveredPendingTurnKey(row.id, claim.revision, Date.now(), null, from), key);
          view.overrides.delete(from);
        } else newerTurn();
        const to = h.registry.getTask(target.taskId)!.sessionId!;
        if (path === "restart") view.overrides.set(from, { openQuestions: 1 });
        if (path === "refused" || path === "confirmed refusal") h.applied.delete(to);
        if (path === "superseded") view.deliverHuman(to, "replacement input");
      }
      return outcome;
    };
    view.deliverHuman(from, "older");
    exhaust();
    const result = await active.fallback.relaunchOnFallback(source.id, "join");
    assert.equal(launches, 1);
    if (duringDispatch) assert.equal(dispatchState, "pending");
    if (path === "dispatch failure" || path === "refused" || path === "confirmed refusal" || path === "before reservation") {
      assert.ok(!result.ok);
      assert.equal(store.getResidentRun(source.id)?.run.pauseReason, null);
      assert.equal(store.returnedResidentMessage(source.id)?.message, "newer");
      assert.equal(h.registry.getTask(source.taskId)?.status, "running");
      assert.deepEqual(active.completed, []);
      assert.deepEqual(active.submitted, []);
      return;
    }
    assert.ok(result.ok);
    const target = result.result.run;
    if (path === "restart") {
      assert.equal(store.residentMove(target.id)?.message, "newer");
      assert.equal(active.submitted.length, 0);
      await active.fallback.stop();
      await h.residents.stop();
      await h.tasks.stop();
      h = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 });
      restoreSession(h, source.taskId);
      restoreSession(h, target.taskId);
      active = fallbackFor(h, sessionsView(h));
      await until(() => active.completed.length, "takeover after restart");
    }
    await active.fallback.relaunchOnFallback(source.id, "replay");
    assert.equal(active.completed.length, 1);
    assert.equal(h.registry.getTask(source.taskId)?.status, "done");
    assert.deepEqual(active.submitted, path === "superseded" ? [] : [
      { sessionId: h.registry.getTask(target.taskId)!.sessionId, text: "newer" },
    ]);
    assert.equal(store.residentMove(target.id)?.message, undefined);
  });
}

for (const scope of ["read", "control"] as const) for (const kind of ["launch", "menu"]) {
  for (const direction of ["fallback", "wake", "check"]) {
    test(`same-scope regrant before reservation cannot authorize ${direction} from ${kind} ${scope}`, async t => {
      overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
      const h = harness();
      const { fallback } = fallbackFor(h, sessionsView(h));
      const p = profile(h, { authority: scope === "read" ? { inspectOtherSessions: true } : { controlOtherSessions: true } });
      if (kind === "launch") h.clicks.add("initial");
      const start = await h.residents.launch(p.id, { requestId: "initial", repoRoot: REPO }, { mayConsumeControlClick: true });
      assert.ok(start.ok && start.result.state === "launched");
      const source = direction === "fallback" ? start.result.run : await moveToFallback(h, start.result.run.id);
      const from = h.registry.getTask(source.taskId)!.sessionId!;
      if (kind === "menu") assert.ok(h.registry.setSessionControlEnabled(from, true, scope));
      assert.ok(h.registry.sessionControlEnabled(from, scope));
      const identity = h.registry.sessionControlIdentity(from);
      h.probe.present = true;
      const request = direction === "fallback" ? residentFallbackRequestId(source.id) : `resident-return:${source.id}`;
      const moving = direction === "fallback" ? fallback.relaunchOnFallback(source.id, "limit")
        : direction === "wake" ? fallback.returnAtWake(source) : fallback.returnCheck(source.id);
      // The first availability await has yielded, before a reservation can record revocation.
      assert.equal(store.residentRunIdentityByRequest(request), null);
      h.residents.sessionControlRevoked(from);
      assert.ok(h.registry.setSessionControlEnabled(from, false));
      assert.ok(h.registry.setSessionControlEnabled(from, true, scope));
      assert.equal(h.registry.sessionControlIdentity(from), identity);
      assert.ok(h.registry.sessionControlEnabled(from, scope));
      await moving;
      const target = store.residentRunIdentityByRequest(request)!;
      assert.ok(store.residentMove(target.id)?.settled);
      const to = h.registry.getTask(target.taskId)!.sessionId!;
      assert.equal(h.registry.sessionControlEnabled(to, "read"), false);
      assert.equal(store.getResidentRun(target.id)?.run.control.authorizedAt, null);
      assert.equal(h.registry.getTask(source.taskId)?.status, "done");
    });
  }
}

test("restart cannot substitute a new menu grant for an interrupted handoff's original grant", async t => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const first = fallbackFor(h, view);
  const source = await launched(h, profile(h).id, "menu-restart");
  const from = h.registry.getTask(source.taskId)!.sessionId!;
  assert.ok(h.registry.setSessionControlEnabled(from, true));
  view.overrides.set(from, { openQuestions: 1 });
  const moving = first.fallback.relaunchOnFallback(source.id, "limit");
  h.residents.sessionControlRevoked(from);
  assert.ok(h.registry.setSessionControlEnabled(from, false));
  const attempt = await moving;
  assert.ok(attempt.ok);
  const target = attempt.result.run;
  assert.ok(!store.residentMove(target.id)?.settled);
  await first.fallback.stop();
  await h.residents.stop();
  await h.tasks.stop();

  const restored = harness();
  restoreSession(restored, source.taskId);
  const to = restoreSession(restored, target.taskId);
  assert.ok(restored.registry.setSessionControlEnabled(from, true));
  const second = fallbackFor(restored, sessionsView(restored));
  await until(() => second.completed.length, "recovered takeover");
  assert.equal(restored.registry.sessionControlEnabled(to, "read"), false);
  assert.equal(store.getResidentRun(target.id)?.run.control.authorizedAt, null);
});

for (const id of ["builtin:sidekick", "builtin:agent-shepherd", "builtin:copilot"]) {
  test(`${id} launches natively, falls back with the appropriate servers and returns natively`, async t => {
    const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
    const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
    const { COPILOT_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
    overrideFeatureFlag(t, COPILOT_FLAG_ID, true);
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, Date.now());
    const h = harness(undefined, BUILTIN_PERSONAS);
    h.residents.mcpCatalog.read = async () => assert.fail("the harness owns native sources");
    const { fallback } = fallbackFor(h, sessionsView(h));
    const system = id === "builtin:copilot";
    const start = await h.residents.launch(id, { requestId: "native-start", repoRoot: null }, { systemLaunch: system });
    assert.ok(start.ok && start.result.state === "launched", JSON.stringify(start));
    const check = (taskId: string, agent: string, mode: string) => {
      const task = h.registry.getTask(taskId)!;
      assert.equal(task.agent, agent);
      const launch = h.residents.mcpLaunchForTask(task);
      assert.equal(launch?.nativeSources, mode);
      assert.deepEqual(launch?.names, []);
      assert.equal(h.registry.sessionControlEnabled(task.sessionId!, "control"), false);
    };
    check(start.result.run.taskId, "claude", "all");
    const moved = await fallback.relaunchOnFallback(start.result.run.id, "limit");
    assert.ok(moved.ok && moved.result.state === "launched", JSON.stringify(moved));
    check(moved.result.run.taskId, "codex", system ? "pinned" : "all");
    if (system) assert.match(moved.result.run.fallbackReason!, /Connectors are disabled/);
    else assert.match(h.notices[0]!.body, /all native MCP sources on Codex/);
    const back = await fallback.relaunchOnPrimary(moved.result.run.id);
    assert.ok(back.ok && back.result.state === "launched", JSON.stringify(back));
    check(back.result.run.taskId, "claude", "all");
  });
}

test("Copilot keeps the fallback live when an empty native primary loses its return snapshot", async t => {
  const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
  const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
  const { COPILOT_PROFILE_ID } = await import("../src/server/copilot/supervisor.ts");
  const { COPILOT_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const { runMcpSnapshot, returnMcpSnapshot } = await import("../src/server/residents/mcp-store.ts");
  overrideFeatureFlag(t, COPILOT_FLAG_ID, true);
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, Date.now());
  const h = harness(undefined, BUILTIN_PERSONAS);
  const { fallback } = fallbackFor(h, sessionsView(h));
  const primary = store.getResidentProfile(COPILOT_PROFILE_ID)!.settings.mcp;
  assert.equal(primary.nativeSources, "all");
  assert.equal(primary.inheritDefaults, false);
  assert.deepEqual(primary.selected, []);
  const start = await h.residents.launch(COPILOT_PROFILE_ID, { requestId: "empty-native", repoRoot: null }, { systemLaunch: true });
  assert.ok(start.ok && start.result.state === "launched", JSON.stringify(start));
  const moved = await fallback.relaunchOnFallback(start.result.run.id, "limit");
  assert.ok(moved.ok && moved.result.state === "launched", JSON.stringify(moved));
  const restricted = moved.result.run;
  // Lose only the return marker. The active, empty Mission-only snapshot stays intact.
  assert.deepEqual(returnMcpSnapshot(restricted.id), []);
  openDb().prepare("UPDATE resident_runs SET mcp_return_count = NULL WHERE id = ?").run(restricted.id);
  assert.equal(returnMcpSnapshot(restricted.id), null);
  assert.deepEqual(runMcpSnapshot(restricted.id), []);

  const back = await fallback.relaunchOnPrimary(restricted.id);
  assert.ok(!back.ok && "result" in back && back.result.state === "failed", JSON.stringify(back));
  assert.match(back.result.error, /missing custom MCP snapshot/);
  assert.equal(store.liveSystemResidentRunId(COPILOT_PROFILE_ID), restricted.id);
  assert.equal(store.getResidentRun(restricted.id)?.run.executionSlot, "fallback");
  assert.equal(store.getResidentRun(restricted.id)?.run.pauseReason, null);
  assert.equal(h.registry.getTask(restricted.taskId)?.status, "running");
  assert.deepEqual(runMcpSnapshot(restricted.id), []);
});

for (const path of [
  "launch-time", "mid-run restart", "missing secret", "missing snapshot", "legacy",
  "native launch-time", "native mid-run", "native name conflict", "native catalog read failure",
]) {
  const native = path.startsWith("native");
  test(`Copilot isolates selected connectors on fallback and checks them on return: ${path}`, async t => {
    const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
    const { BUILTIN_PERSONAS } = await import("../src/server/workflows/builtin-personas.ts");
    const { COPILOT_PROFILE_ID } = await import("../src/server/copilot/supervisor.ts");
    const { COPILOT_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
    const { CreateResidentMcpServerSchema } = await import("../src/shared/resident-mcp.ts");
    const mcp = await import("../src/server/residents/mcp-store.ts");
    const launch = await import("../src/server/residents/mcp-launch.ts");
    overrideFeatureFlag(t, COPILOT_FLAG_ID, true);
    overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, Date.now());
    t.after(() => { openDb().prepare("DELETE FROM resident_profile_overrides WHERE profile_id = ?").run(COPILOT_PROFILE_ID); });
    let h = harness(undefined, BUILTIN_PERSONAS);
    let { fallback } = fallbackFor(h, sessionsView(h));
    const name = `connector-${crypto.randomUUID()}`;
    const definition = (version: string) => CreateResidentMcpServerSchema.parse({
      name, harnesses: ["claude"], transport: { type: "stdio", command: `command-${version}`,
        env: [{ name: "KEY", secret: true, value: `secret-${version}` }] },
    });
    const server = await h.residents.createMcpServer(definition("original"));
    const { parseClaudeServer } = await import("../src/server/residents/mcp-catalog.ts");
    h.residents.mcpCatalog.read = async agent => ({
      agent, problem: null, readAt: Date.now(),
      servers: [parseClaudeServer("inherited", { command: "original-global" }, {})],
    });
    const p = store.getResidentProfile(COPILOT_PROFILE_ID)!;
    assert.ok(h.residents.writeProfileOverrides(p.id, p.revision, {
      mcp: { nativeSources: native ? "all" : "pinned", inheritDefaults: true, selected: [{ source: "custom", id: server.id }] },
    }).ok);
    h.probe.present = !path.endsWith("launch-time");
    const start = await h.residents.launch(p.id, { requestId: "copilot:start", repoRoot: null }, { systemLaunch: true });
    assert.ok(start.ok && start.result.state === "launched", JSON.stringify(start));
    h.probe.present = true;
    await h.residents.updateMcpServer(server.id, { ...definition("changed"), name: `new-${name}`, expectedRevision: 1 });
    h.residents.mcpCatalog.read = async () => assert.fail("handoff must not reload the catalog");
    const moved = path.endsWith("launch-time") ? start : await fallback.relaunchOnFallback(start.result.run.id, "limit");
    assert.ok(moved.ok && moved.result.state === "launched", JSON.stringify(moved));
    const restricted = moved.result.run;
    assert.equal(restricted.executionSlot, "fallback");
    assert.match(restricted.fallbackReason ?? "", /Use the primary for connectors/);
    assert.deepEqual(mcp.runMcpSnapshot(restricted.id), []);
    assert.equal(mcp.runMcpSecretValues(restricted.id, "custom", name).size, 0);
    assert.deepEqual(launch.residentMcpLaunchForRun(restricted.id)!.forStart(), []);
    if (path === "mid-run restart") {
      await fallback.stop();
      await h.residents.stop();
      await h.tasks.stop();
      h = harness({ present: true, signedOut: false, calls: 0, blockedUntil: Date.now() + 60_000 }, BUILTIN_PERSONAS);
      restoreSession(h, restricted.taskId);
      h.residents.mcpCatalog.read = async () => assert.fail("restart must not reload the catalog");
      fallback = fallbackFor(h, sessionsView(h)).fallback;
    }
    if (path === "missing secret") openDb().prepare("DELETE FROM resident_run_mcp_secrets WHERE server = ?").run(name);
    if (path === "missing snapshot") mcp.removeRunMcpSnapshot(restricted.id);
    if (path === "legacy") openDb().prepare("UPDATE resident_runs SET mcp_return_count = NULL WHERE id = ?").run(restricted.id);
    const catalogFailure = path === "native catalog read failure";
    if (catalogFailure) assert.deepEqual(mcp.returnMcpSnapshot(restricted.id)?.map(server => server.name), [name]);
    if (native) h.residents.mcpCatalog.read = async agent => {
      assert.equal(agent, "claude");
      const servers = path === "native name conflict" ? [parseClaudeServer(name, { command: "new-global" }, {})] : [];
      return { agent, servers, problem: catalogFailure ? "configuration is unreadable" : null, readAt: Date.now() };
    };
    const back = await fallback.relaunchOnPrimary(restricted.id);
    if (path.startsWith("missing") || path === "legacy" || path === "native name conflict" || catalogFailure) {
      assert.ok(!back.ok && "result" in back && back.result.state === "failed", JSON.stringify(back));
      if (catalogFailure) {
        assert.match(back.result.error, /could not read Claude Code's global MCP servers: configuration is unreadable/);
      } else if (path === "native name conflict") {
        assert.ok(back.result.error.includes(`custom MCP server ${name} has the same name as`), back.result.error);
      } else assert.match(back.result.error, /missing .*relaunch/i);
      if (native) {
        assert.equal(store.getResidentRun(restricted.id)?.run.executionSlot, "fallback");
        assert.equal(h.registry.getTask(restricted.taskId)?.status, "running");
        assert.deepEqual(launch.residentMcpLaunchForRun(restricted.id)!.forStart(), []);
      }
      assert.equal(store.liveSystemResidentRunId(p.id), restricted.id);
      assert.equal(store.getResidentRun(restricted.id)?.run.pauseReason, null);
      return;
    }
    assert.ok(back.ok && back.result.state === "launched", JSON.stringify(back));
    const runId = back.result.run.id;
    assert.equal(store.liveSystemResidentRunId(p.id), runId);
    const entries = launch.residentMcpLaunchForRun(runId)!.forStart();
    assert.deepEqual(entries.map(entry => entry.name), native ? [name] : ["inherited", name]);
    if (!native) {
      const global = mcp.runMcpSnapshot(runId)![0]!.transport;
      assert.ok(global.type === "stdio" && global.command === "original-global");
    }
    const entry = entries.at(-1)!;
    assert.ok(entry.shape === "launcher");
    assert.ok(!JSON.stringify(entry).includes("secret-"));
    const { ticket } = JSON.parse(readFileSync(entry.args.at(-1)!, "utf8"));
    const grant = { runId, server: name, ticket };
    const redeemed = launch.redeemResidentMcpTicket(grant);
    assert.ok(redeemed.ok && redeemed.definition.transport === "stdio");
    assert.equal(redeemed.definition.command, "command-original");
    assert.equal(redeemed.definition.env.KEY, "secret-original");
    assert.equal(launch.redeemResidentMcpTicket(grant).ok, false);
    launch.removeResidentMcpRunState(restricted.id);
    assert.equal(mcp.returnMcpSnapshot(restricted.id), null);
  });
}
