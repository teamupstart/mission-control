import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { mkSession, mkTaskSummary } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";
import type { Persona } from "../src/shared/workflow.ts";
import type { ServerEvent, Session } from "../src/shared/types.ts";

// The resident model fallback (`resident-model-fallback`): the schema, the drivers' `exhausted`
// mapping, the launch-time trigger, the mid-run move and the return. A real Registry, TaskManager
// and resident store; only the dispatcher, the harness probes and the session view are stand-ins.

ensureNativeStateLockAddon();

const home = tempDir("mission-residents-fallback-");
process.env.HARNESS_HOME = home;

const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
const { Registry } = await import("../src/server/registry.ts");
const { RESIDENT_LAUNCH_TASK_CREATE, TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { ResidentManager } = await import("../src/server/residents/manager.ts");
const { ResidentFallback, residentLaunchExecution } = await import("../src/server/residents/fallback.ts");
const store = await import("../src/server/residents/store.ts");
const loopStore = await import("../src/server/residents/loop-store.ts");
const { upsertSdkSession } = await import("../src/server/sdk/store.ts");
const { openDb } = await import("../src/server/db.ts");
const { codexTurnFailure } = await import("../src/server/harness/codex/sdk.ts");
const { CLAUDE_FIVE_HOUR_WINDOW_MS, claudeUsageBlockedUntil } = await import("../src/server/harness/claude/sdk.ts");
const {
  RESIDENT_FALLBACK_PAUSE_REASON,
  ResidentExecutionFallbackSchema,
  ResidentExecutionSectionSchema,
  ResidentProfileRevisionSchema,
  residentFallbackRequestId,
  residentFallbackSettings,
  residentRunSummary,
} = await import("../src/shared/residents.ts");
const { RESIDENT_MODEL_FALLBACK_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");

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

function settings(over: { fallback?: object | null; loop?: object; name?: string } = {}) {
  return ResidentProfileRevisionSchema.parse({
    identity: { name: over.name ?? "Groomer" },
    persona: { personaId: PERSONA.id },
    execution: { agent: "claude", model: "claude-sonnet-5-5", effort: "medium", fallback: over.fallback === undefined ? FALLBACK : over.fallback },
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
  const effective = residentFallbackSettings(base, (id) => id.endsWith("1"));
  assert.deepEqual(
    { agent: effective.execution.agent, model: effective.execution.model, effort: effective.execution.effort },
    { agent: "codex", model: "gpt-5.6-terra", effort: "medium" },
  );
  assert.deepEqual(effective.mcp.selected, [{ source: "custom", id: "00000000-0000-4000-8000-000000000001" }],
    "the primary harness's global server and a custom server that does not apply are dropped");
  assert.equal(effective.mcp.inheritDefaults, true);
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
  assert.equal(codexTurnFailure(turnError("context_length_exceeded", "contextWindowExceeded")), null);
  assert.equal(codexTurnFailure(turnError("Your input exceeds the context window of this model.", "other")), null);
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
    present: async (agent) => probe.present && !probe.missing?.has(agent),
    accountProblem: async () => (probe.signedOut ? "Claude Code is not signed in" : null),
    usageBlockedUntil: async (_agent, _now, exhaustedAt) => {
      probe.calls += 1;
      (probe.exhaustedAt ??= []).push(exhaustedAt);
      return probe.blockedUntil;
    },
  };
}

function harness(probe: Probe = { present: true, signedOut: false, blockedUntil: null, calls: 0 }) {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  /** Harnesses whose tasks the dispatcher refuses, after every check before it has passed. */
  const refuseDispatch = new Set<string>();
  (tasks as unknown as { dispatcher: { dispatch(id: string): Promise<void> } }).dispatcher = {
    async dispatch(id) {
      await Promise.resolve();
      const task = registry.getTask(id)!;
      if (refuseDispatch.has(task.agent)) {
        registry.upsertTask({ ...task, status: "failed", error: `${task.agent} could not be dispatched`, updatedAt: Date.now() });
        return;
      }
      upsertSdkSession({
        id: `sdk-${id}`, agent: task.agent, agentSessionId: null, cwd: `/worktrees/${id}`, taskId: id,
        model: task.model, effort: task.effort, permissionMode: null, status: "starting", turnInProgress: true,
      });
      registry.upsertTask({ ...task, status: "running", sessionId: `sdk-${id}` });
    },
  };
  const residents = new ResidentManager({
    registry,
    createTask: (input, internal) => tasks.create(input, internal, RESIDENT_LAUNCH_TASK_CREATE),
    persona: (id) => (id === PERSONA.id ? PERSONA : null),
    resolveRepoRoot: async () => ({ ok: true as const, repoRoot: REPO }),
    launchResponseWaitMs: 5_000,
    availability: availability(probe),
  });
  residents.start();
  managers.push(residents);
  return { registry, residents, probe, refuseDispatch };
}

type Harness = ReturnType<typeof harness>;

/** The view of each resident session the fallback reads: idle unless a test says otherwise. */
function sessionsView(h: Harness) {
  const overrides = new Map<string, Partial<Session>>();
  const turnDone: Array<(event: { sessionId: string; failure: { kind: "capacity" | "exhausted"; message: string } | null }) => void> = [];
  const delivered: Array<(event: { sessionId: string; turnId: string; deliveredAt: number; humanText?: string }) => void> = [];
  const events = new Set<(event: ServerEvent) => void>();
  const getSession = (id: string): Session | undefined => {
    const task = h.registry.listTasks().find((candidate) => candidate.sessionId === id);
    if (!task) return undefined;
    return mkSession({
      id, runtime: "sdk", state: "idle", terminals: [], pendingTurns: [],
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
    deliverHuman(sessionId: string, text: string) { for (const fn of delivered) fn({ sessionId, turnId: `t-${text}`, deliveredAt: 1, humanText: text }); },
    endTurn(sessionId: string, failure: { kind: "capacity" | "exhausted"; message: string } | null) { for (const fn of turnDone) fn({ sessionId, failure }); },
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
    submit: (sessionId, text) => {
      submitted.push({ sessionId, text });
      return over.submit ? over.submit(sessionId, text) : { ok: true };
    },
    completeTask: async (taskId, outcome) => { completed.push({ taskId, outcome }); },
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

test("with the flag on, a launch whose primary harness is missing or signed out starts on the fallback, saying why", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness({ present: false, signedOut: false, blockedUntil: null, calls: 0 });
  const p = profile(h);
  const run = await launched(h, p.id, "req-missing");
  assert.equal(run.executionSlot, "fallback");
  assert.equal(run.fallbackReason, "Claude Code not installed");
  assert.equal(run.settings.execution.agent, "codex", "a fallback run reads its fallback's execution");
  const task = h.registry.getTask(run.taskId)!;
  assert.deepEqual({ agent: task.agent, model: task.model, effort: task.effort }, { agent: "codex", model: "gpt-5.6-terra", effort: "medium" });
  assert.deepEqual(residentRunSummary(run)?.fallback, { agent: "codex", model: "gpt-5.6-terra", reason: "Claude Code not installed" });

  h.probe.present = true;
  h.probe.signedOut = true;
  const signedOut = await launched(h, p.id, "req-signed-out");
  assert.equal(signedOut.fallbackReason, "Claude Code not signed in");

  h.probe.signedOut = false;
  const primary = await launched(h, p.id, "req-available");
  assert.equal(primary.executionSlot, "primary");
  assert.equal(residentRunSummary(primary)?.fallback, null);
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

test("a move whose launch fails after its checks resumes the run it paused, and completes nothing", async (t) => {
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
  // The quick turn ends before the driver's send resolved, so no message is known yet.
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your limit" });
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
  // A wake's turn exhausts with no message of the operator's, and its move is refused.
  view.endTurn(sessionId, { kind: "exhausted", message: "You've hit your limit" });
  await until(() => !internals.exhaustedBeforeDelivery.has(sessionId), "the refused move to clear the late marker");
  view.deliverHuman(sessionId, "triage the backlog");
  assert.equal(internals.unanswered.get(sessionId), "triage the backlog", "an unrelated message stays unanswered");
  // A marker still set when the move fails sends a late message back to the same place.
  internals.exhaustedBeforeDelivery.set(sessionId, { runId: run.id, at: Date.now() });
  internals.unanswered.delete(sessionId);
  view.deliverHuman(sessionId, "and the inbox");
  await until(() => internals.unanswered.get(sessionId), "the late message back among the unanswered");
  assert.equal(internals.unanswered.get(sessionId), "and the inbox");
});

test("a return check on a fallback run at its cap does not return it, and arms the next check", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const run = await onFallback(h, { name: "Capped return", loop: { enabled: true, iterationCap: 1, delaySeconds: 300 } });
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

test("a move whose pending launch later fails restores the held-back message", async (t) => {
  overrideFeatureFlag(t, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  const h = harness();
  const view = sessionsView(h);
  const { fallback } = fallbackFor(h, view);
  const unanswered = (fallback as unknown as { unanswered: Map<string, string> }).unanswered;
  const run = await launched(h, profile(h).id, "req-pending-fails");
  const sessionId = h.registry.getTask(run.taskId)!.sessionId!;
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
  assert.equal(unanswered.get(sessionId), "triage the backlog");
  assert.equal(store.getResidentRun(run.id)!.run.endedAt, null);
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

async function onFallback(h: Harness, over: Parameters<typeof settings>[0] = {}) {
  h.probe.present = false;
  const run = await launched(h, profile(h, over).id, `req-${over.name ?? "fallback"}`);
  h.probe.present = true;
  assert.equal(run.executionSlot, "fallback");
  return run;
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
  const internals = fallback as unknown as { unanswered: Map<string, string>; requeued: Set<string> };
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
  await until(() => internals.unanswered.get(nextSession), "the refused message held for the new session");
  assert.equal(submitted.length, 1, "a refusal that cannot clear is not tried again");
  assert.equal(internals.unanswered.get(nextSession), "triage the backlog");
  assert.equal(internals.requeued.has(next.id), false, "not recorded as re-sent");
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
