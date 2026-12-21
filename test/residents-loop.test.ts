import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { ServerEvent, Session, Task, TranscriptMessage } from "../src/shared/types.ts";
import {
  RESIDENT_COMPACTION_FOCUS, RESIDENT_CONTEXT_OVERFLOW_PAUSE_REASON, RESIDENT_OPERATOR_PAUSE_REASON, residentRunSummary, ResidentProfileRevisionSchema,
  type ResidentLoopSettings, type ResidentProfile, type ResidentRun,
} from "../src/shared/residents.ts";
import type { ResidentScheduleSection } from "../src/shared/resident-schedule.ts";
import { foldAttention } from "../src/web/lib/attention.ts";
import { residentWakeMarker } from "../src/shared/resident-turn.ts";
import { mkSession, mkTask, mkTaskSummary, meta } from "./helpers/session-fixture.ts";
import { openDb, recordDriverSessionUsage, sessionSpendSince } from "../src/server/db.ts";
import { BUILTIN_RESIDENTS, type BuiltinResident } from "../src/server/residents/builtin-residents.ts";
import { upsertSdkSession } from "../src/server/sdk/store.ts";
import * as store from "../src/server/residents/store.ts";
import * as state from "../src/server/residents/loop-store.ts";
import { ResidentLoop } from "../src/server/residents/loop.ts";
import { RESIDENT_RESTATEMENT_HEADING, residentStandingRestatement, residentStandingSection } from "../src/server/residents/launch.ts";
import { Registry, type SessionCompacted, type TurnDelivered } from "../src/server/registry.ts";
import type { SessionMessages } from "../src/server/harness/index.ts";
import type { SdkTurnFailure } from "../src/server/harness/types.ts";
import { scheduleResidentIteration } from "../src/mcp/resident-pacing.ts";
import { CompactionCompletion, CompactionError, compactionStallMs } from "../src/server/harness/compaction.ts";
import { LiveRunDraining } from "../src/server/live-run.ts";
import { RESIDENT_LOOP_SETTINGS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { dispatchSetting } from "../src/server/settings-dispatcher.ts";
import { residentLoopSettings } from "../src/server/residents/settings.ts";
import { ResidentManager } from "../src/server/residents/manager.ts";
import { BUILTIN_PERSONAS } from "../src/server/workflows/builtin-personas.ts";
import type { SettingsRequest } from "../src/shared/settings-mcp.ts";

const loops: ResidentLoop[] = [];
beforeEach(() => openDb().exec("DELETE FROM resident_runs; DELETE FROM resident_profile_overrides; DELETE FROM resident_profile_revisions; DELETE FROM resident_profiles; DELETE FROM sdk_sessions; DELETE FROM usage_ledger;"));
afterEach(async () => { for (const loop of loops.splice(0)) await loop.stop(); });
const flush = () => delay(15);
/**
 * Wait until `done` holds, for at most `ms`. For a restore that awaits several steps before its
 * first observable effect: a fixed `flush` can elapse before the first step runs when the machine
 * is loaded (several test files at once), which reads as the wake never happening.
 */
async function settled(done: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await delay(5);
}

test("an observation exception is contained and the next event can schedule normally", t => {
  const pending: Array<() => void> = [];
  t.mock.method(globalThis, "queueMicrotask", (fn: () => void) => pending.push(fn));
  const logged = t.mock.method(console, "error", () => {});
  const f = fixture(); f.loop();
  const failure = t.mock.method(openDb(), "prepare", () => { throw new Error("temporary database failure"); });
  assert.doesNotThrow(() => pending.shift()!());
  failure.mock.restore();
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /resident run run/);
  assert.equal(f.run().nextWakeAt, null);
  f.complete();
  while (pending.length) pending.shift()!();
  assert.equal(f.run().nextWakeAt, f.now + 300_000, "queued bookkeeping is released despite the exception");
  assert.deepEqual(f.calls, []);
});

test("an operator pause stays out of attention while a guardrail pause is owed", () => {
  const f = fixture(); const loop = f.loop();
  const attention = () => foldAttention({ sessions: [f.session], reviews: [], ensembles: [], residentRuns: [residentRunSummary(f.run())!] });
  loop.pause("run");
  assert.equal(attention().total, 0);
  loop.pause("run", "Spend guardrail reached");
  assert.equal(attention().total, 1);
  assert.equal(attention().items[0]?.kind, "session_blocked");
});

test("the inbox draws no row for a stale needs-you hold, while a guardrail pause still gets one", () => {
  // No loop runs here, so nothing can lift the hold first: this isolates the inbox's own filter.
  const f = fixture();
  const attention = () => foldAttention({ sessions: [f.session], reviews: [], ensembles: [], residentRuns: [residentRunSummary(f.run())!] });
  assert.equal(f.session.pendingReviews, 0, "no review is open on the session");
  state.pauseResident("run", "needs-you");
  assert.equal(f.run().loopState, "paused"); assert.equal(f.run().pauseReason, "needs-you");
  assert.equal(attention().total, 0);
  assert.deepEqual(attention().items, [], "no 'Waiting on you: needs-you' row with nothing to answer");
  state.pauseResident("run", "Spend guardrail reached");
  assert.equal(attention().total, 1);
  const row = attention().items[0];
  assert.equal(row?.kind, "session_blocked");
  assert.equal(row?.kind === "session_blocked" ? row.activity : null, "Spend guardrail reached");
});

function fixture(options: Partial<ResidentLoopSettings> | BuiltinResident = {}, launched = true, schedule?: Partial<ResidentScheduleSection>, start = 1_800_000_000_000, extra: {
  execution?: object;
  returnToPrimary?: ConstructorParameters<typeof ResidentLoop>[0]["returnToPrimary"];
  wakeAt?: (run: ResidentRun, dueAt: number, now: number) => number | undefined;
  sharedInstructions?: string;
} = {}) {
  let now = start;
  const profileId = "settings" in options ? options.id : "profile";
  const settings = "settings" in options ? options.settings : ResidentProfileRevisionSchema.parse({ identity: { name: "Watcher" }, persona: { personaId: "p" }, loop: options, ...(schedule ? { schedule } : {}), ...(extra.execution ? { execution: extra.execution } : {}) });
  if ("settings" in options) store.reconcileBuiltinResidentProfiles([options], now);
  else store.createResidentProfile({ id: profileId, settings, at: now });
  store.reserveResidentRun({ id: "run", profileId, profileRevision: 1, taskId: "task", launchRequestId: "request",
    launchInput: { version: 1, repoRoot: "/repo", additionalRepoRoots: [], instructions: "" }, repoSpelling: "/repo", persona: { personaId: "p", name: "Observer", guidanceMarkdown: "Observe" }, runInstructions: "", sharedInstructions: extra.sharedInstructions, at: now });
  if (launched) store.markResidentRunLaunched("run", null, now);
  let session = mkSession({ id: "sdk:resident", runtime: "sdk", state: "idle", terminals: [], task: mkTaskSummary({ id: "task", kind: "resident" }),
    workCycle: { logicalKey: "native", generation: 1, active: false, completedAt: now, updatedAt: now }, meta: meta({ contextPct: 5 }) });
  const listeners = new Set<(event: ServerEvent) => void>();
  const humans = new Set<(event: TurnDelivered) => void>();
  const compactions = new Set<(event: SessionCompacted) => void>();
  const turnsDone = new Set<(event: { sessionId: string; failure: SdkTurnFailure | null }) => void>();
  const focuses: string[] = [];
  const calls: string[] = [];
  /** Every summary the loop published, as the registry received it. */
  const published: Array<NonNullable<ReturnType<typeof residentRunSummary>>> = [];
  let send: "accept" | "null" | "gate_throw" | "driver_throw" | "draining" = "accept";
  let beforeSendFailure: (() => void) | undefined;
  // A measured compaction, announced the way both drivers do: the boundary's `compacted` event
  // reaches the registry's listeners before the result that completes the operation.
  let compact = async () => {
    calls.push("compact");
    for (const fn of compactions) fn({ sessionId: session.id });
    session = { ...session, workCycle: { ...session.workCycle!, generation: session.workCycle!.generation + 1 } };
    return 5;
  };
  let transcript = "";
  let transcriptTurn: Pick<TranscriptMessage, "id" | "ts" | "origin"> = { id: "wake-turn", ts: now };
  let unreadable = false;
  let refreshedContext: number | null = null;
  let onRefresh: (() => void) | null = null;
  /** Runs while a send waits its turn on the session chain, before the last-moment check. */
  let onSendWait: (() => void) | null = null;
  let task = mkTask({ id: "task", sessionId: session.id, kind: "resident" });
  const registry = {
    subscribe: (fn: (e: ServerEvent) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    onTurnDelivered: (fn: (event: TurnDelivered) => void) => { humans.add(fn); return () => { humans.delete(fn); }; },
    onCompacted: (fn: (event: SessionCompacted) => void) => { compactions.add(fn); return () => { compactions.delete(fn); }; },
    onDriverTurnDone: (fn: (event: { sessionId: string; failure: SdkTurnFailure | null }) => void) => { turnsDone.add(fn); return () => { turnsDone.delete(fn); }; },
    getTask: () => task,
    getSession: () => session,
    upsertResidentRun: (run: NonNullable<ReturnType<typeof import("../src/shared/residents.ts").residentRunSummary>>) => { published.push(run); for (const fn of listeners) fn({ type: "resident_run_upsert", run }); },
  };
  const deps = { registry, refreshSession: () => {
    onRefresh?.();
    if (refreshedContext !== null) session = { ...session, meta: meta({ contextPct: refreshedContext }) };
  }, now: () => now, messages: () => ({ path: "/fixture", read: {
    size: () => transcript.length,
    after: (_path: string, offset: number) => {
      if (unreadable) throw new Error("unreadable");
      return { messages: transcript.slice(offset) ? [{ role: "user", text: transcript.slice(offset), ...transcriptTurn }] : [], end: transcript.length, atEnd: true };
    },
  } } as unknown as SessionMessages), sdk: {
    compact: async (_id: string, focus: string) => { focuses.push(focus); return compact(); },
    sendWhenIdle: async (_id: string, turn: { text: string }, before?: () => string | null) => {
      if (send === "gate_throw") {
        beforeSendFailure?.();
        throw new Error("gate");
      }
      onSendWait?.();
      if (before?.() || send === "null") return null;
      if (send === "draining") throw new LiveRunDraining();
      calls.push(turn.text);
      if (send === "driver_throw") {
        beforeSendFailure?.();
        throw new Error("lost acknowledgement");
      }
      session = { ...session, state: "working", workCycle: { ...session.workCycle!, active: true, generation: session.workCycle!.generation + 1, completedAt: null } };
      transcript += turn.text;
      return "started" as const;
    },
  }, ...(extra.returnToPrimary ? { returnToPrimary: extra.returnToPrimary } : {}), ...(extra.wakeAt ? { wakeAt: extra.wakeAt } : {}) };
  function loop() { const value = new ResidentLoop(deps); loops.push(value); value.start(); return value; }
  const emit = () => { for (const fn of listeners) fn({ type: "session_upsert", session }); };
  const publishProfile = (profile: ResidentProfile) => {
    for (const fn of listeners) fn({ type: "resident_profile_upsert", profile });
  };
  /** A driver turn ending, as the registry announces it after the idle transition. */
  const endTurn = (failure: SdkTurnFailure | null) => { for (const fn of turnsDone) fn({ sessionId: session.id, failure }); };
  return { loop, calls, focuses, published, settings, registry, publishProfile, endTurn, get session() { return session; }, get now() { return now; }, advance: (ms: number) => { now += ms; },
    run: () => store.getResidentRun("run")!.run, rows: () => openDb().prepare("SELECT * FROM resident_iterations ORDER BY seq").all() as unknown as state.ResidentIteration[],
    setSend: (value: typeof send, onFailure?: () => void) => { send = value; beforeSendFailure = onFailure; },
    setCompact: (fn: typeof compact) => { compact = fn; },
    refreshContext: (value: number) => { refreshedContext = value; },
    onRefresh: (fn: (() => void) | null) => { onRefresh = fn; },
    onSendWait: (fn: (() => void) | null) => { onSendWait = fn; },
    /** What the registry holds for the run's task, as the loop reads it at wake time. */
    setTask: (patch: Partial<Task>) => { task = { ...task, ...patch }; },
    patch: (value: Partial<Session>) => { session = { ...session, ...value }; emit(); },
    complete: (generation = session.workCycle!.generation) => { session = { ...session, state: "idle", workCycle: { ...session.workCycle!, generation, active: false, completedAt: now, updatedAt: now } }; emit(); },
    human: (turnId = "human") => { session = { ...session, state: "working", workCycle: { ...session.workCycle!, active: true, generation: session.workCycle!.generation + 1 } }; for (const fn of humans) fn({ sessionId: session.id, turnId, deliveredAt: now }); emit(); },
    transcript: (text: string, turn: Partial<typeof transcriptTurn> = {}) => {
      transcript = text;
      transcriptTurn = { id: "wake-turn", ts: now, ...turn };
    },
    unreadable: () => { unreadable = true; },
    /** The driver reports a compaction the loop did not start. */
    compacted: () => { for (const fn of compactions) fn({ sessionId: session.id }); },
  };
}

function enableLiveSchedules(enabled: boolean) {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: RESIDENT_LOOP_SETTINGS_FLAG_ID, enabled }).ok, true);
}

function settingsFixture(f: ReturnType<typeof fixture>, builtins?: readonly BuiltinResident[]) {
  const registry = new Registry();
  registry.subscribe(event => {
    if (event.type === "resident_profile_upsert") f.publishProfile(event.profile);
  });
  const manager = new ResidentManager({
    registry,
    createTask: () => { throw new Error("A schedule edit cannot create a task."); },
    persona: id => BUILTIN_PERSONAS.find(p => p.id === id) ?? BUILTIN_PERSONAS[0] ?? null,
    now: () => f.now,
    ...(builtins && { builtins }),
  });
  const callerRegistry = { ...f.registry, taskForSession: () => f.registry.getTask() };
  const call = (request: SettingsRequest, caller = f.session.id) =>
    dispatchSetting(request, residentLoopSettings(manager, callerRegistry, caller), () => null);
  const get = (key: string) => {
    const result = call({ operation: "get", key });
    assert.ok(result.ok && result.operation === "get" && result.version);
    return result;
  };
  return { call, get, manager, registry };
}

test("loop schedule settings are discoverable by name, scoped to the resident and versioned by profile saves", t => {
  const f = fixture({ prompt: "Private standing loop text" });
  const peer = store.createResidentProfile({ id: "peer", settings: {
    ...f.settings, identity: { ...f.settings.identity, name: "Agent Platform PM Fixture" },
  }, at: f.now });
  const { call, get: read, manager, registry } = settingsFixture(f);
  const key = "residents.profile.loopSchedule";
  const get = () => read(key);
  assert.deepEqual(call({ operation: "find", query: "watcher" }), {
    ok: true,
    operation: "find",
    matches: [{ key, label: "Watcher loop schedule", access: "read-write" }],
  });
  enableLiveSchedules(false);
  assert.deepEqual(call({ operation: "find", query: "watcher" }), { ok: true, operation: "find", matches: [] });
  enableLiveSchedules(true);
  t.after(() => enableLiveSchedules(true));
  for (const query of ["watcher", "resident", "loop", "hours", "interval", "active"]) {
    const found = call({ operation: "find", query });
    assert.ok(found.ok && found.operation === "find" && found.matches.some(m => m.key === key && m.access === "read-write"));
  }
  const peerKey = "residents.peer.loopSchedule";
  assert.deepEqual(call({ operation: "find", query: peer.name }), {
    ok: true, operation: "find", matches: [{ key: peerKey, label: `${peer.name} loop schedule`, access: "read-only" }],
  });
  const value = {
    enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "00:00", timeZone: "America/New_York", delaySeconds: 14_400,
  };
  const { version } = get();
  assert.deepEqual(call({ operation: "get", key: peerKey }), {
    ok: true, operation: "get", key: peerKey, type: "object", value: get().value,
  });
  const set = { operation: "set", key, expectedVersion: version, value } as const;
  assert.match(JSON.stringify(call({ ...set, key: peerKey })), /"error":"read_only"/);
  assert.match(JSON.stringify(call(set, "sdk:non-resident")), /"error":"read_only"/);
  assert.match(JSON.stringify(call({ operation: "set", key, value })), /"error":"version_required"/);
  for (const invalid of [
    { timeZone: "Mars/Olympus" }, { timeZone: "+01:00" }, { days: [7] }, { days: [1, 1] }, { days: [] },
    { start: "24:00" }, { start: "22:00", end: "06:00" }, { delaySeconds: 59 }, { delaySeconds: 604_801 },
    { delaySeconds: 90.5 }, { prompt: "Overrides are out of scope" },
  ]) {
    assert.match(JSON.stringify(call({ ...set, value: { ...value, ...invalid } })), /"error":"invalid_value"/);
  }
  assert.equal(store.getResidentProfile("profile")!.revision, 1);
  assert.deepEqual(call(set), { ok: true, operation: "set", key, value });
  assert.deepEqual(get().value, value);
  const saved = store.getResidentProfile("profile")!;
  assert.equal(saved.revision, 2);
  assert.deepEqual(registry.getResidentProfile("profile"), saved);
  assert.deepEqual(store.residentProfileRevision("profile", 2), saved.settings);
  assert.equal(saved.settings.loop.prompt, f.settings.loop.prompt);
  assert.deepEqual(saved.settings.mcp, f.settings.mcp);
  assert.equal(f.run().profileRevision, 1);
  assert.equal(f.run().settings.loop.delaySeconds, 14_400);
  const afterSet = get();
  manager.updateProfile("profile", 2, {
    ...saved.settings, identity: { ...saved.settings.identity, name: "Renamed Watcher" },
    loop: { ...saved.settings.loop, delaySeconds: 7200 },
  });
  assert.match(JSON.stringify(call({ ...set, expectedVersion: afterSet.version })), /"error":"stale_version"/);
  assert.deepEqual(get().value, { ...value, delaySeconds: 7200 });
  assert.deepEqual(call({ operation: "find", query: "renamed watcher" }), {
    ok: true, operation: "find", matches: [{ key, label: "Renamed Watcher loop schedule", access: "read-write" }],
  });
  for (const delaySeconds of [60, 604_800]) {
    const current = get();
    assert.deepEqual(call({ ...set, expectedVersion: current.version, value: { ...value, delaySeconds } }),
      { ok: true, operation: "set", key, value: { ...value, delaySeconds } });
    const profile = store.getResidentProfile("profile")!;
    assert.equal(store.residentProfileRevision(profile.id, profile.revision)?.loop.delaySeconds, delaySeconds);
    assert.deepEqual(get().value, { ...value, delaySeconds });
  }
});

test("MCP reads an existing overnight schedule and requires a valid window on every write", t => {
  enableLiveSchedules(true);
  t.after(() => enableLiveSchedules(false));
  const overnight = { enabled: true, days: [1, 2, 3, 4, 5], start: "22:00", end: "06:00", timeZone: "UTC" };
  const f = fixture({}, true, overnight);
  const { call, get } = settingsFixture(f);
  const key = "residents.profile.loopSchedule";
  const original = get(key);
  const value = { ...overnight, delaySeconds: 300 };
  assert.deepEqual(original.value, value);

  for (const edit of [{ delaySeconds: 600 }, { days: [1, 3, 5] }, { end: "07:00" }, { start: "21:00" }]) {
    const result = call({ operation: "set", key, expectedVersion: original.version, value: { ...value, ...edit } });
    assert.ok(!result.ok && result.error === "invalid_value");
  }
  assert.deepEqual(get(key), original);
  assert.equal(store.getResidentProfile("profile")?.revision, 1);
  assert.deepEqual(f.run().settings.schedule, overnight);

  const valid = { ...value, start: "09:00", end: "17:00", delaySeconds: 600 };
  assert.deepEqual(call({ operation: "set", key, expectedVersion: original.version, value: valid }),
    { ok: true, operation: "set", key, value: valid });
  assert.deepEqual(get(key).value, valid);
  assert.equal(store.getResidentProfile("profile")?.revision, 2);
});

test("only a launched built-in resident may save its own schedule and the override survives reconciliation", t => {
  enableLiveSchedules(true);
  t.after(() => enableLiveSchedules(false));
  const builtin = BUILTIN_RESIDENTS.find(p => p.id === "builtin:agent-shepherd")!;
  const f = fixture(builtin, false);
  const { call, get, manager, registry } = settingsFixture(f, [builtin]);
  const key = `residents.${builtin.id}.loopSchedule`;
  const value = { enabled: true, days: [1, 3, 5], start: "08:00", end: "17:00", timeZone: "UTC", delaySeconds: 3600 };
  const set = { operation: "set", key, value } as const;
  const expectReadOnly = (expectedVersion: string) => {
    assert.deepEqual(call({ operation: "find", query: builtin.settings.identity.name }), {
      ok: true, operation: "find",
      matches: [{ key, label: `${builtin.settings.identity.name} loop schedule`, access: "read-only" }],
    });
    assert.match(JSON.stringify(call({ ...set, expectedVersion })), /"error":"read_only"/);
  };
  expectReadOnly("pending-run");
  store.markResidentRunLaunched("run", null, f.now);
  const { version } = get(key);
  assert.match(JSON.stringify(call({ ...set, expectedVersion: version }, "sdk:peer")), /"error":"read_only"/);
  const refused = manager.updateProfile(builtin.id, 1, builtin.settings);
  assert.ok(!refused.ok && refused.status === 409);
  assert.deepEqual(call({ ...set, expectedVersion: version }), { ok: true, operation: "set", key, value });
  const saved = store.getResidentProfile(builtin.id)!;
  const { delaySeconds, ...schedule } = value;
  assert.deepEqual(saved.settings, { ...builtin.settings, schedule, loop: { ...builtin.settings.loop, delaySeconds } });
  assert.equal(saved.revision, 2);
  assert.deepEqual(registry.getResidentProfile(builtin.id), saved);
  assert.deepEqual(store.residentProfileRevision(builtin.id, 1), builtin.settings);
  assert.equal(store.residentProfileRevision(builtin.id, 2)?.loop.delaySeconds, delaySeconds);
  assert.deepEqual(store.reconcileBuiltinResidentProfiles([builtin], f.now + 100), []);
  assert.deepEqual(get(key).value, value);
  assert.deepEqual(f.run().settings.schedule, schedule);
  const latest = get(key);
  store.endResidentRun("run", f.now);
  expectReadOnly(latest.version!);
  assert.equal(store.getResidentProfile(builtin.id)!.revision, 2);
});

test("live schedule edits cancel the old timer, honor active hours and keep explicit pacing", async t => {
  enableLiveSchedules(true);
  t.after(() => enableLiveSchedules(false));
  const start = Date.parse("2026-12-14T08:00:00Z");
  const f = fixture({}, true, undefined, start);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  const loop = f.loop();
  await settle();
  assert.equal(f.run().nextWakeAt, start + 300_000);
  const save = (expectedRevision: number, settings: typeof f.settings) => {
    const result = store.updateResidentProfile({ id: "profile", expectedRevision, settings, at: f.now });
    assert.equal(result.status, "ok");
    f.publishProfile(result.profile);
  };
  const settings = {
    ...f.settings, loop: { ...f.settings.loop, delaySeconds: 600, prompt: "Another launch only" },
    schedule: { enabled: true, days: [1], start: "09:00", end: "17:00", timeZone: "UTC" },
  };
  save(1, settings);
  await settle();
  assert.equal(f.published.at(-1)?.nextWakeAt, start + 600_000);
  await elapse(3_599_999);
  assert.equal(f.calls.length, 0);
  await elapse(1);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0]!.includes(f.settings.loop.prompt));
  f.complete();
  await settle();
  assert.equal(f.run().nextWakeAt, f.now + 600_000);
  const paced = loop.schedule(f.session, { callId: "paced", delaySeconds: 900, reason: "explicit pacing" });
  save(2, { ...settings, loop: { ...settings.loop, delaySeconds: 7200 } });
  assert.equal(f.run().nextWakeAt, paced.nextWakeAt);
  assert.equal(f.run().wakeReason, "explicit pacing");
  assert.equal(f.run().profileRevision, 1);
});

test("shortening the cadence wakes an overdue resident once before its old deadline", async t => {
  enableLiveSchedules(true);
  t.after(() => enableLiveSchedules(false));
  const f = fixture({ delaySeconds: 900 });
  const { manager } = settingsFixture(f);
  const completedAt = f.now;
  const originalWake = completedAt + 900_000;
  const savedAt = completedAt + 700_000;
  const revisedDelaySeconds = 300;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const advanceTo = async (at: number) => {
    const elapsed = at - f.now;
    f.advance(elapsed);
    t.mock.timers.tick(elapsed);
    await settle();
  };
  f.loop();
  await settle();
  assert.equal(f.run().nextWakeAt, originalWake);
  await advanceTo(savedAt);
  assert.deepEqual(f.calls, []);

  const saved = manager.updateLoopSchedule("profile", 1, {
    schedule: f.settings.schedule, delaySeconds: revisedDelaySeconds,
  });
  assert.ok(saved.ok);
  const revisedWake = completedAt + revisedDelaySeconds * 1000;
  assert.equal(f.run().nextWakeAt, revisedWake, "the cadence still starts at the previous turn completion");
  assert.ok(revisedWake < f.now);
  await settle();
  await advanceTo(savedAt + 1);
  assert.equal(f.calls.length, 1, "the overdue wake sends promptly");
  assert.match(f.calls[0]!, /mission-resident:run:2/);
  assert.equal(f.rows().at(-1)?.sent_at, savedAt + 1);

  f.complete();
  await settle();
  assert.equal(f.run().nextWakeAt, savedAt + 1 + revisedDelaySeconds * 1000);
  await advanceTo(originalWake);
  assert.equal(f.calls.length, 1, "the old deadline never sends a second wake");
});

test("disabling the preview keeps the applied schedule and wake after another profile save", async t => {
  enableLiveSchedules(true);
  t.after(() => enableLiveSchedules(false));
  const completedAt = Date.parse("2026-12-14T08:00:00Z");
  const f = fixture({}, true, undefined, completedAt);
  const { manager } = settingsFixture(f);
  const appliedSchedule = { enabled: true, days: [1], start: "08:10", end: "16:00", timeZone: "UTC" };
  const delaySeconds = 600;
  const appliedWake = completedAt + delaySeconds * 1000;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const advanceTo = async (at: number) => {
    const elapsed = at - f.now;
    f.advance(elapsed);
    t.mock.timers.tick(elapsed);
    await settle();
  };
  f.loop();
  await settle();
  assert.equal(f.run().nextWakeAt, completedAt + 300_000);
  const applied = manager.updateLoopSchedule("profile", 1, { schedule: appliedSchedule, delaySeconds });
  assert.ok(applied.ok);
  await settle();
  assert.equal(f.run().nextWakeAt, appliedWake);
  assert.equal(f.published.at(-1)?.nextWakeAt, appliedWake);

  enableLiveSchedules(false);
  const laterSchedule = { enabled: true, days: [2], start: "11:00", end: "19:00", timeZone: "UTC" };
  const laterCadence = 1800;
  const saved = manager.updateProfile("profile", applied.profile.revision, {
    ...applied.profile.settings,
    schedule: laterSchedule,
    loop: { ...applied.profile.settings.loop, delaySeconds: laterCadence },
  });
  assert.ok(saved.ok);
  assert.deepEqual(saved.profile.settings.schedule, laterSchedule);
  assert.equal(saved.profile.settings.loop.delaySeconds, laterCadence);
  assert.deepEqual(f.run().settings.schedule, appliedSchedule, "the later save leaves the applied schedule in effect");
  assert.equal(f.run().settings.loop.delaySeconds, delaySeconds);
  assert.equal(f.run().nextWakeAt, appliedWake);

  await settle();
  await advanceTo(appliedWake - 1);
  assert.deepEqual(f.calls, []);
  await advanceTo(appliedWake);
  assert.equal(f.calls.length, 1);
  assert.equal(f.rows().at(-1)?.sent_at, appliedWake);
});

test("a cadence edit during compaction defers the wake before it is claimed", async t => {
  enableLiveSchedules(true);
  t.after(() => enableLiveSchedules(false));
  const f = fixture();
  const { manager } = settingsFixture(f);
  const completedAt = f.now;
  const originalWake = completedAt + 300_000;
  const revisedWake = completedAt + 900_000;
  let finishCompaction!: (measured: number) => void;
  const compaction = new Promise<number>(resolve => { finishCompaction = resolve; });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const advanceTo = async (at: number) => {
    const elapsed = at - f.now;
    f.advance(elapsed);
    t.mock.timers.tick(elapsed);
    await settle();
  };
  f.setCompact(async () => {
    f.calls.push("compact");
    const measured = await compaction;
    f.compacted();
    f.patch({ meta: meta({ contextPct: measured }) });
    return measured;
  });
  f.patch({ meta: meta({ contextPct: 80 }) });
  f.loop();
  try {
    await settle();
    assert.equal(f.run().nextWakeAt, originalWake);
    await advanceTo(originalWake);
    assert.deepEqual(f.calls, ["compact"]);
    assert.equal(f.run().loopState, "compacting");
    const saved = manager.updateLoopSchedule("profile", 1, { schedule: f.settings.schedule, delaySeconds: 900 });
    assert.ok(saved.ok);
    assert.equal(f.run().nextWakeAt, revisedWake);
  } finally {
    finishCompaction(5);
  }
  await settle();
  assert.deepEqual(f.calls, ["compact"]);
  assert.equal(f.rows().length, 1, "the old wake was never claimed");
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.published.at(-1)?.nextWakeAt, revisedWake);
  await advanceTo(revisedWake - 1);
  assert.deepEqual(f.calls, ["compact"]);
  await advanceTo(revisedWake);
  assert.match(f.calls[1]!, /mission-resident:run:2/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.rows().at(-1)?.sent_at, revisedWake);
});

for (const edit of ["cadence", "active hours"] as const) test(`a queued wake is postponed by a change to its ${edit}`, async t => {
  enableLiveSchedules(true);
  t.after(() => enableLiveSchedules(false));
  const start = Date.parse("2026-12-14T08:00:00Z");
  const f = fixture({}, true, undefined, start);
  const { manager } = settingsFixture(f);
  const cadence = edit === "cadence";
  const revisedWake = cadence ? 600_000 : 3_600_000;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  f.loop();
  await settle();
  f.onSendWait(() => {
    f.onSendWait(null);
    const write = manager.updateLoopSchedule("profile", 1, {
      delaySeconds: cadence ? 600 : 300,
      schedule: cadence ? f.settings.schedule : { enabled: true, days: [1], start: "09:00", end: "17:00", timeZone: "UTC" },
    });
    assert.equal(write.ok, true);
  });
  await elapse(300_000);
  assert.equal(f.calls.length, 0);
  if (cadence) assert.equal(f.run().nextWakeAt, start + revisedWake);
  assert.equal(f.rows().at(-1)?.delivery, "released");
  await elapse(revisedWake - 300_001);
  assert.equal(f.calls.length, 0);
  await elapse(1);
  assert.equal(f.calls.length, 1);
});

for (const boundary of ["before", "after"] as const) test(`a queued wake fails ${boundary} crossing the send boundary during a cadence edit`, async t => {
  enableLiveSchedules(true);
  t.after(() => enableLiveSchedules(false));
  const f = fixture();
  const { manager } = settingsFixture(f);
  const originalDelay = 300_000;
  const revisedDelay = 600_000;
  const originalWake = f.now + originalDelay;
  const revisedWake = f.now + revisedDelay;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  f.loop();
  await settle();
  assert.equal(f.run().nextWakeAt, originalWake);
  f.setSend(boundary === "before" ? "gate_throw" : "driver_throw", () => {
    manager.updateLoopSchedule("profile", 1, {
      schedule: f.settings.schedule, delaySeconds: revisedDelay / 1000,
    });
  });
  await elapse(originalDelay);
  assert.equal(f.run().settings.loop.delaySeconds, revisedDelay / 1000);
  f.setSend("accept");

  if (boundary === "before") {
    assert.equal(f.rows().at(-1)?.delivery, "released");
    assert.equal(f.run().loopState, "waiting");
    assert.equal(f.run().nextWakeAt, revisedWake);
    assert.equal(f.calls.length, 0);
    await elapse(revisedDelay - originalDelay - 1);
    assert.equal(f.calls.length, 0);
    await elapse(1);
    assert.equal(f.calls.length, 1);
    assert.equal(f.rows().at(-1)?.delivery, "sent");
  } else {
    assert.equal(f.rows().at(-1)?.delivery, "unconfirmed");
    assert.equal(f.run().loopState, "paused");
    assert.equal(f.run().pauseReason, "wake delivery unconfirmed");
    assert.equal(f.run().nextWakeAt, null);
    assert.equal(f.calls.length, 1);
    await elapse(revisedDelay - originalDelay);
    assert.equal(f.calls.length, 1);
    assert.equal(f.rows().at(-1)?.delivery, "unconfirmed");
  }
});

test("defaults, launch evidence, and one-time adoption keep pending, failed and ended runs uncounted", async () => {
  const f = fixture({}, false);
  assert.equal(f.run().iteration, 0); assert.equal(f.rows().length, 0);
  store.adoptResidentLaunch("run", f.now); assert.equal(f.run().iteration, 0);
  store.markResidentRunFailed("run", "never started", f.now);
  store.adoptResidentLaunch("run", f.now); assert.equal(f.rows().length, 0);
  openDb().prepare("UPDATE resident_runs SET launch_state = 'launched', ended_at = NULL, loop_state = 'waiting' WHERE id = 'run'").run();
  const loop = f.loop(); await flush(); await loop.stop(); f.loop(); await flush();
  assert.equal(f.run().iteration, 1); assert.equal(f.run().lastSeq, 1); assert.equal(f.rows()[0]!.trigger, "launch");
  assert.equal(f.run().settings.loop.iterationCap, 200); assert.equal(f.run().settings.loop.spendCapUsd, 20);
  store.endResidentRun("run", f.now);
  openDb().exec("DELETE FROM resident_iterations; UPDATE resident_runs SET iteration = 0, last_seq = 0;");
  store.adoptResidentLaunch("run", f.now); assert.equal(f.rows().length, 0);
});

test("completion is consumed once, one-shot pacing uses completion time, duplicate ends cannot overwrite it", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 300_000);
  await loop.runNow("run");
  loop.schedule(f.session, { callId: "first", delaySeconds: 1200, reason: "wait for deployment" });
  f.advance(40_000); f.complete(); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 1_200_000); assert.equal(f.run().wakeReason, "wait for deployment");
  const due = f.run().nextWakeAt; f.advance(10_000); f.complete(); await flush(); assert.equal(f.run().nextWakeAt, due);
  await loop.runNow("run"); f.complete(); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 300_000); assert.equal(f.run().iteration, 3);
  assert.equal(f.calls.length, 2); assert.deepEqual(f.rows().map(r => r.seq), [1, 2, 3]);
});

test("last new intent wins, clamp applies, replay cannot undo a newer request, and receipts outlive retention", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); await loop.runNow("run");
  const first = loop.schedule(f.session, { callId: "a", delaySeconds: 0, reason: "early" }); assert.equal(first.delaySeconds, 60);
  const second = loop.schedule(f.session, { callId: "b", delaySeconds: 999999, reason: "late" }); assert.equal(second.delaySeconds, 3600);
  assert.deepEqual(loop.schedule(f.session, { callId: "a", delaySeconds: 0, reason: "early" }), first);
  f.complete(); await flush(); const due = f.run().nextWakeAt; assert.equal(due, f.now + 3_600_000);
  await loop.stop(); f.advance(8 * state.RESIDENT_DAY_MS); state.pruneResidentLoop(f.now);
  assert.deepEqual(state.paceResident("run", { callId: "a", delaySeconds: 0, reason: "early" }, 2, f.now), first);
  assert.equal(f.run().nextWakeAt, due);
  const late = state.paceResident("run", { callId: "c", delaySeconds: 120, reason: "new" }, 2, f.now);
  assert.equal(late.pending, false); assert.equal(f.run().nextWakeAt, f.now + 120_000);
  store.endResidentRun("run", f.now); assert.equal(openDb().prepare("SELECT * FROM resident_pacing_calls").all().length, 0);
});

test("pending pacing survives restart and continuation under a later generation", async () => {
  const f = fixture(); const first = f.loop(); await flush(); await first.runNow("run");
  first.schedule(f.session, { callId: "restart", delaySeconds: 1200, reason: "pending" }); await first.stop();
  f.advance(1000); f.loop(); f.complete(4); await flush(); assert.equal(f.run().nextWakeAt, f.now + 1_200_000);
});

test("Run now on a paused idle session waits for the resume instead of re-waking itself", async t => {
  const f = fixture(); const loop = f.loop(); await flush();
  // Bounded, so a regression fails here instead of starving the event loop for good.
  const forward = globalThis.queueMicrotask.bind(globalThis);
  let enqueued = 0;
  t.mock.method(globalThis, "queueMicrotask", (fn: () => void) => { enqueued++; if (enqueued <= 200) forward(fn); });
  f.patch({ pause: { reason: "operator", phase: "frozen", since: f.now, interrupted: null, stopped: true } });
  assert.equal(await loop.runNow("run"), "queued");
  await flush();
  assert.ok(enqueued < 20, `observation re-woke the run ${enqueued} times`);
  assert.deepEqual(f.calls, [], "nothing is sent into a paused session");
  assert.notEqual(f.run().runRequestedAt, null, "the queued Run now is kept for the resume");
  t.mock.restoreAll();
  f.patch({ pause: null });
  await flush();
  assert.equal(f.calls.length, 1, "lifting the pause sends it");
  assert.equal(f.run().runRequestedAt, null);
});

test("human precedence cancels pacing and uses a fresh default cadence", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  loop.schedule(f.session, { callId: "late", delaySeconds: 60, reason: "old" });
  f.human(); await flush(); assert.equal(f.run().nextWakeAt, null); assert.equal(await loop.runNow("run"), "queued");
  assert.equal(f.run().runRequestedAt, f.now); loop.cancelRunNow("run"); assert.equal(f.run().runRequestedAt, null); assert.equal(f.calls.length, 0);
  f.complete(); await flush(); assert.equal(f.run().nextWakeAt, f.now + 300_000);
  f.human(); loop.schedule(f.session, { callId: "human", delaySeconds: 600, reason: "new" }); f.complete(); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 600_000);

});

for (const working of [false, true]) test(`resuming an ${working ? "active" : "idle"} resident preserves completion pacing`, async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  loop.schedule(f.session, { callId: "old-delay", delaySeconds: 1200, reason: "old reason" });
  loop.pause("run");
  f.advance(10_000);
  if (working) f.human();
  loop.resume("run");
  assert.equal(f.run().pauseReason, null);
  assert.equal(f.run().wakeReason, null);
  const resumedAt = f.now;
  assert.equal(f.run().nextWakeAt, working ? null : resumedAt + 300_000);
  assert.equal(f.run().loopState, working ? "working" : "waiting");
  f.advance(5_000); f.complete(); await flush();
  assert.equal(f.run().nextWakeAt, (working ? f.now : resumedAt) + 300_000,
    "an active turn starts its cadence on completion; an already consumed turn cannot move the resumed wake");
  assert.equal(f.run().iteration, 1);
  assert.equal(f.calls.length, 0, "resuming never sends immediately or counts a human turn");
});

test("manual compaction finishes below threshold before sending and never counts as an iteration", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); f.patch({ meta: meta({ contextPct: 80 }) });
  await loop.runNow("run"); assert.equal(f.calls[0], "compact"); assert.match(f.calls[1]!, /mission-resident:run:2/);
  assert.equal(f.run().iteration, 2); assert.equal(f.rows().length, 2);
});

for (const threshold of [70, 45]) test(`context threshold ${threshold}%: compact at the boundary, not just below, before sending`, async () => {
  const f = fixture({ contextThreshold: threshold }); const loop = f.loop(); await flush();
  f.patch({ meta: meta({ contextPct: threshold - 0.01 }) });
  await loop.runNow("run");
  assert.equal(f.calls.length, 1, "just below the threshold sends without compaction");
  assert.match(f.calls[0]!, /mission-resident:run:2/);
  assert.equal(f.run().iteration, 2);
  f.complete(); await flush();

  let finishCompaction!: (pct: number) => void;
  const compacted = new Promise<number>(resolve => { finishCompaction = resolve; });
  f.setCompact(async () => { f.calls.push("compact"); return compacted; });
  f.patch({ meta: meta({ contextPct: threshold }) });
  const wake = loop.runNow("run");
  await flush();
  assert.deepEqual(f.calls.slice(1), ["compact"], "at the threshold, sending waits for compaction");
  assert.equal(f.run().loopState, "compacting");
  assert.equal(f.run().iteration, 2);
  assert.equal(f.rows().length, 2, "compaction does not claim an iteration");

  finishCompaction(threshold - 0.01);
  await wake;
  assert.equal(f.calls.length, 3);
  assert.match(f.calls[2]!, /mission-resident:run:3/);
  assert.equal(f.run().iteration, 3);
  assert.equal(f.rows().length, 3);
});

test("a scheduled wake on a capped fallback run pauses at the cap instead of returning to the primary", async () => {
  for (const iterationCap of [1, 200]) {
    openDb().exec("DELETE FROM resident_iterations; DELETE FROM resident_runs; DELETE FROM resident_profile_revisions; DELETE FROM resident_profiles;");
    const returns: string[] = [];
    const f = fixture({ iterationCap }, true, undefined, undefined, {
      execution: { agent: "claude", fallback: { agent: "codex", model: "gpt-5.6-terra", effort: "medium" } },
      returnToPrimary: async (run) => { returns.push(run.id); return true; },
    });
    openDb().prepare("UPDATE resident_runs SET execution_slot = 'fallback', fallback_reason = 'Claude Code usage limit' WHERE id = 'run'").run();
    assert.equal(f.run().executionSlot, "fallback");
    const first = f.loop(); await flush(); await first.stop();
    f.advance(301_000);
    f.loop();
    if (iterationCap === 1) {
      await settled(() => f.run().loopState === "paused");
      assert.match(f.run().pauseReason ?? "", /Iteration guardrail/);
      assert.deepEqual(returns, [], "a capped chain never launches the return's opening turn");
    } else {
      await settled(() => returns.length > 0);
      assert.ok(returns.length > 0, "under its cap, the wake asks to return the run to its primary");
      assert.ok(returns.every((id) => id === "run"));
    }
  }
});

test("a cadence edit while return to primary is pending defers the wake", async t => {
  enableLiveSchedules(true);
  t.after(() => enableLiveSchedules(false));
  let finishProbe!: () => void;
  const pendingProbe = new Promise<void>(resolve => { finishProbe = resolve; });
  let attempts = 0;
  const eligibility: boolean[] = [];
  const f = fixture({}, true, undefined, undefined, {
    execution: { agent: "claude", fallback: { agent: "codex", model: "gpt-5.6-terra", effort: "medium" } },
    returnToPrimary: async (_run, stillIdle) => {
      attempts += 1;
      await pendingProbe;
      eligibility.push(stillIdle());
      return false;
    },
  });
  openDb().prepare("UPDATE resident_runs SET execution_slot = 'fallback' WHERE id = 'run'").run();
  const { manager } = settingsFixture(f);
  const originalWake = f.now + 300_000;
  const revisedWake = f.now + 900_000;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const advanceTo = async (at: number) => {
    const elapsed = at - f.now;
    f.advance(elapsed);
    t.mock.timers.tick(elapsed);
    await settle();
  };
  f.loop();
  try {
    await settle();
    assert.equal(f.run().nextWakeAt, originalWake);
    await advanceTo(originalWake);
    assert.equal(attempts, 1);
    assert.deepEqual(eligibility, []);
    assert.deepEqual(f.calls, []);
    const saved = manager.updateLoopSchedule("profile", 1, { schedule: f.settings.schedule, delaySeconds: 900 });
    assert.ok(saved.ok);
    assert.equal(f.run().nextWakeAt, revisedWake);
    // A fall-through after the probe would compact before reaching the final send guard.
    f.patch({ meta: meta({ contextPct: 80 }) });
  } finally {
    finishProbe();
  }
  await settle();
  assert.deepEqual(eligibility, [false], "the changed deadline makes the pending return ineligible");
  assert.deepEqual(f.calls, [], "the old wake neither compacts nor sends after the probe");
  assert.equal(f.rows().length, 1, "the old wake was never claimed");
  assert.equal(f.run().nextWakeAt, revisedWake);

  f.patch({ meta: meta({ contextPct: 5 }) });
  await advanceTo(revisedWake - 1);
  assert.equal(attempts, 1);
  assert.deepEqual(f.calls, []);
  await advanceTo(revisedWake);
  assert.deepEqual(eligibility, [false, true]);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0]!, /mission-resident:run:2/);
  assert.equal(f.rows().at(-1)?.sent_at, revisedWake);
});

test("an overdue wake refreshes context after restore before deciding whether to compact", async () => {
  const f = fixture(); const first = f.loop(); await flush(); await first.stop();
  f.patch({ meta: null });
  f.refreshContext(80);
  f.advance(301_000);
  f.loop(); await settled(() => f.calls.length >= 2);
  assert.equal(f.calls[0], "compact");
  assert.match(f.calls[1]!, /mission-resident:run:2/);
  assert.equal(f.run().iteration, 2);
});

test("compaction without measured headroom pauses, and a human arriving during compaction prevents the wake", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); f.patch({ meta: meta({ contextPct: 80 }) });
  f.setCompact(async () => 80); await loop.runNow("run"); assert.equal(f.calls.length, 0); assert.equal(f.run().loopState, "paused");
  loop.resume("run"); f.setCompact(async () => { f.human(); return 5; }); await loop.runNow("run");
  assert.equal(f.calls.length, 0); assert.notEqual(f.run().loopState, "compacting"); assert.equal(f.run().iteration, 1);
});

for (const outcome of ["null", "gate_throw", "driver_throw"] as const) test(`${outcome}: each delivery settles conservatively and sequence numbers are never reused`, async () => {
  const f = fixture(); const loop = f.loop(); await flush(); f.setSend(outcome); await loop.runNow("run");
  assert.equal(f.rows()[1]!.delivery, outcome === "driver_throw" ? "unconfirmed" : "released");
  assert.equal(f.run().iteration, outcome === "driver_throw" ? 2 : 1);
  f.setSend("accept"); await loop.runNow("run"); assert.equal(f.rows()[2]!.seq, 3); assert.equal(f.rows()[2]!.delivery, "sent");
});

for (const evidence of ["marker", "marker_prefix", "before_offset", "changed_conversation", "unbound_session", "legacy_claim", "stale_row", "remote_copy", "unreadable", "null_offset"] as const) test(`restart reconciles ${evidence} evidence before retention, without resending`, async () => {
  const f = fixture({ prompt: "Recorded loop prompt" }); const marker = residentWakeMarker("run", 2) + "\n" + f.settings.loop.prompt;
  const offset = evidence === "before_offset" ? marker.length : evidence === "null_offset" ? null : 0;
  state.completeResidentGeneration("run", 1, f.now);
  state.claimResidentWake("run", "loop", offset, f.now, evidence === "legacy_claim" ? null : f.session.agentSessionId);
  assert.throws(() => openDb().prepare("INSERT INTO resident_iterations (run_id,seq,trigger,delivery,claimed_at) VALUES ('run',3,'loop','claimed',?)").run(f.now), /UNIQUE/);
  f.transcript(evidence === "marker_prefix" ? residentWakeMarker("run", 2) + "\nPlease review this saved wake marker." : marker, {
    ts: evidence === "stale_row" ? f.now - 60_000 : f.now,
    ...(evidence === "remote_copy" && { origin: "remote" as const }),
  });
  if (evidence === "unreadable") f.unreadable();
  if (evidence === "changed_conversation") f.patch({ agentSessionId: "a-different-native-conversation" });
  if (evidence === "unbound_session") f.patch({ agentSessionId: null });
  f.advance(8 * state.RESIDENT_DAY_MS);
  const loop = f.loop(); await flush(); await loop.stop();
  assert.equal(f.run().iteration, 2); assert.equal(f.run().lastSeq, 2);
  if (evidence === "marker") assert.equal(f.rows().length, 0, "a confirmed claim can be pruned");
  else {
    assert.equal(f.run().pauseReason, "wake delivery unconfirmed");
    assert.equal(f.rows()[0]!.delivery, "unconfirmed");
    assert.equal(f.rows()[0]!.message_id, null);
  }
  assert.equal(f.calls.length, 0);
});

test("Run now with no measured context pauses before claiming or sending", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.patch({ meta: null });
  await loop.runNow("run");
  assert.match(f.run().pauseReason ?? "", /Context cannot be measured/);
  assert.equal(f.run().lastSeq, 1);
  assert.deepEqual(f.rows().map(row => row.trigger), ["launch"]);
  assert.deepEqual(f.calls, []);
});

test("an overdue scheduled wake is rearmed once; stopping and ending prevent any further turn", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); await loop.stop(); f.advance(301_000);
  const restarted = f.loop(); await flush(); assert.equal(f.calls.length, 1);
  f.complete(); await flush(); store.endResidentRun("run", f.now); await restarted.stop(); f.advance(301_000); f.loop(); await flush();
  assert.equal(f.calls.length, 1); assert.throws(() => state.claimResidentWake("run", "loop", null, f.now), /ended/);
  assert.throws(() => restarted.resume("run"), /ended/);
});

test("ending with a claim reconciles its evidence without pausing or rearming the ended run", async () => {
  const f = fixture(); state.claimResidentWake("run", "loop", 0, f.now); store.endResidentRun("run", f.now);
  f.loop(); await flush(); assert.equal(f.run().loopState, "ended"); assert.equal(f.run().nextWakeAt, null); assert.equal(f.calls.length, 0);
});

for (const action of ["resume", "runNow"] as const) test(`uncertain delivery survives repeated restarts until ${action} allocates a new sequence`, async () => {
  const f = fixture(); state.claimResidentWake("run", "loop", null, f.now);
  const first = f.loop(); await flush(); await first.stop();
  const second = f.loop(); await flush();
  assert.equal(f.run().iteration, 2); assert.equal(f.run().lastSeq, 2);
  assert.equal(f.run().loopState, "paused"); assert.equal(f.calls.length, 0);
  if (action === "resume") {
    second.resume("run"); await second.stop(); f.advance(301_000); f.loop(); await flush();
  } else await second.runNow("run");
  assert.deepEqual(f.rows().map(row => [row.seq, row.delivery]), [[1, "sent"], [2, "unconfirmed"], [3, "sent"]]);
  assert.equal(f.run().iteration, 3); assert.equal(f.calls.length, 1);
});

test("retention preserves counters and old unresolved claims while removing only settled expiring evidence", () => {
  const f = fixture();
  const released = state.claimResidentWake("run", "loop", 0, f.now)!; state.settleResidentClaim(released, "released", f.now);
  const unresolved = state.claimResidentWake("run", "loop", 0, f.now)!;
  f.advance(8 * state.RESIDENT_DAY_MS);
  const countBefore = state.residentGuardrail(f.run(), f.now);
  state.pruneResidentLoop(f.now);
  assert.deepEqual(f.rows().map(row => [row.seq, row.delivery]), [[unresolved.seq, "claimed"]]);
  assert.equal(f.run().iteration, 1); assert.equal(f.run().lastSeq, 3);
  assert.equal(state.residentGuardrail(f.run(), f.now), countBefore);
});

test("rolling iteration window excludes the exact boundary, includes uncertainty, and ignores releases", async () => {
  const f = fixture({ iterationCap: 2 }); const loop = f.loop(); await flush();
  f.advance(1); const uncertain = state.claimResidentWake("run", "loop", 0, f.now)!; state.settleResidentClaim(uncertain, "unconfirmed", f.now);
  assert.throws(() => loop.resume("run"), /Iteration guardrail.*Resume after/);
  f.advance(state.RESIDENT_DAY_MS - 1); assert.equal(state.residentGuardrail(f.run(), f.now), null);
  loop.resume("run"); const released = state.claimResidentWake("run", "run_now", 0, f.now)!; state.settleResidentClaim(released, "released", f.now);
  assert.equal(state.residentGuardrail(f.run(), f.now), null); assert.equal(f.run().iteration, 2); assert.equal(f.run().lastSeq, 3);
  f.advance(1); assert.equal(state.residentGuardrail(f.run(), f.now), null);
});

test("Bug Fix Inspector lets the current turn finish and blocks subsequent wakes while rolling spend is over $20", async () => {
  const inspector = BUILTIN_RESIDENTS.find(profile => profile.id === "builtin:bug-fix-inspector")!;
  const f = fixture(inspector);
  const model = "claude-sonnet-5-5";
  const nativeId = "inspector-budget";
  upsertSdkSession({ id: f.session.id, agent: "claude", agentSessionId: nativeId, cwd: "/repo",
    taskId: f.run().taskId, model, effort: "xhigh", permissionMode: null, status: "running", turnInProgress: false });
  function charge(turnId: string, reportedCostUsd: number) {
    recordDriverSessionUsage({ noteKey: nativeId, sessionId: f.session.id, agent: "claude", turnId, ts: f.now,
      models: [{ modelId: model, input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoningOutput: 0, reportedCostUsd }] });
  }

  const firstChargeAt = f.now;
  charge("launch", 19.50);
  const loop = f.loop();
  await flush();
  await loop.runNow("run");
  assert.equal(f.calls.length, 1, "a turn can start below the cap");
  f.advance(1000);
  charge("completed-turn", 1);
  f.complete();
  await flush();
  assert.equal(sessionSpendSince([nativeId], f.now - state.RESIDENT_DAY_MS).costUsd, 20.50);

  // Restore when the next scheduled pass is due, using the persisted charges.
  await loop.stop();
  f.advance(45 * 60_000);
  const restored = f.loop();
  await flush();
  assert.equal(f.run().loopState, "paused");
  assert.match(f.run().pauseReason!, /Spend guardrail reached/);
  assert.equal(f.calls.length, 1, "the scheduled wake never reached the SDK");
  f.advance(firstChargeAt + state.RESIDENT_DAY_MS - 1 - f.now);
  await assert.rejects(restored.runNow("run"), /Spend guardrail reached/);
  assert.equal(f.calls.length, 1, "Run now also respects the cap");
  f.advance(1);
  await restored.runNow("run");
  assert.equal(f.calls.length, 2, "the first charge has expired and another turn can start");
});

test("the spend guardrail follows a session across the conversation ids a compaction gives it", () => {
  const inspector = BUILTIN_RESIDENTS.find(profile => profile.id === "builtin:bug-fix-inspector")!;
  const f = fixture(inspector);
  const model = "claude-sonnet-5-5";
  // A Gemini Resident's compaction moves it to a new conversation; the row keeps the latest id.
  upsertSdkSession({ id: f.session.id, agent: "claude", agentSessionId: "after-compaction", cwd: "/repo",
    taskId: f.run().taskId, model, effort: "xhigh", permissionMode: null, status: "running", turnInProgress: false });
  for (const [noteKey, reportedCostUsd] of [["before-compaction", 19.5], ["after-compaction", 1]] as const) {
    recordDriverSessionUsage({ noteKey, sessionId: f.session.id, agent: "claude", turnId: noteKey, ts: f.now,
      models: [{ modelId: model, input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoningOutput: 0, reportedCostUsd }] });
  }
  assert.equal(sessionSpendSince(["after-compaction"], f.now - state.RESIDENT_DAY_MS).costUsd, 1, "by note key alone, the earlier conversation is missed");
  assert.equal(sessionSpendSince(["after-compaction"], f.now - state.RESIDENT_DAY_MS, [f.session.id]).costUsd, 20.5);
  f.advance(1);
  assert.match(state.residentGuardrail(f.run(), f.now) ?? "", /Spend guardrail reached/);
});

test("200 counted turns fill the default cap and a pinned profile remains unchanged after editing and restart", async () => {
  const f = fixture();
  for (let seq = 2; seq <= 200; seq++) openDb().prepare("INSERT INTO resident_iterations (run_id,seq,trigger,delivery,claimed_at) VALUES ('run',?,'loop','sent',?)").run(seq, f.now);
  const edited = ResidentProfileRevisionSchema.parse({ ...f.settings, loop: { delaySeconds: 1, iterationCap: null, spendCapUsd: null, contextThreshold: 90 } });
  store.updateResidentProfile({ id: "profile", expectedRevision: 1, settings: edited, at: f.now });
  const loop = f.loop(); await flush(); await loop.runNow("run");
  assert.equal(f.run().settings.loop.delaySeconds, 300); assert.equal(f.run().settings.loop.iterationCap, 200);
  assert.equal(f.run().loopState, "paused"); assert.equal(f.calls.length, 0);
});

test("MCP timeout, late commit, replay, and new intent retain their distinct outcomes", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); await loop.runNow("run");
  const keepAlive = delay(100);
  let commit!: () => void;
  const unknown = await scheduleResidentIteration({ callId: "timeout", delaySeconds: 1200 }, async (body) => new Promise<Response>((resolve) => {
    commit = () => resolve(Response.json(loop.schedule(f.session, body as Parameters<typeof loop.schedule>[1])));
  }), 10);
  assert.equal("code" in unknown && unknown.code, "outcome_unknown"); assert.equal(unknown.callId, "timeout");
  f.advance(5000); commit(); await flush(); f.complete(); await flush(); const due = f.run().nextWakeAt;
  assert.equal(due, f.now + 1_200_000); f.advance(5000);
  const post = async (body: unknown) => Response.json(loop.schedule(f.session, body as Parameters<typeof loop.schedule>[1]));
  await scheduleResidentIteration({ callId: "timeout", delaySeconds: 1200 }, post); assert.equal(f.run().nextWakeAt, due);
  await scheduleResidentIteration({ callId: "new", delaySeconds: 1200 }, post); assert.equal(f.run().nextWakeAt, f.now + 1_200_000);
  const untyped = await scheduleResidentIteration({ callId: "500", delaySeconds: 90 }, async body => { loop.schedule(f.session, body as Parameters<typeof loop.schedule>[1]); return Response.json({ error: "lost" }, { status: 500 }); });
  assert.equal("code" in untyped && untyped.code, "outcome_unknown"); const committed = f.run().nextWakeAt;
  f.advance(1000); await scheduleResidentIteration({ callId: "500", delaySeconds: 90 }, post); assert.equal(f.run().nextWakeAt, committed);
  await keepAlive;
});

test("a non-answering transport or body has a bounded unknown result; typed refusals record nothing", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); await loop.runNow("run");
  const alive = delay(100);
  for (const post of [async () => new Promise<Response>(() => {}), async () => new Response(new ReadableStream({ start() {} }))]) {
    const result = await scheduleResidentIteration({ delaySeconds: 1200 }, post, 10); assert.equal("code" in result && result.code, "outcome_unknown");
  }
  f.complete(); await flush(); assert.equal(f.run().nextWakeAt, f.now + 300_000);
  for (const post of [async () => Response.json({ code: "not_recorded", error: "paused" }, { status: 409 }), async () => { throw new Error("connect", { cause: { code: "ECONNREFUSED" } }); }]) {
    const result = await scheduleResidentIteration({ delaySeconds: 60 }, post); assert.equal("code" in result && result.code, "not_recorded");
  }
  assert.equal(openDb().prepare("SELECT * FROM resident_pacing_calls").all().length, 0); await alive;
});

for (const contextPct of [null, NaN, Infinity, -1]) test(`unmeasured context (${contextPct}) pauses before any wake claim, then measured context can resume`, async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.patch({ meta: meta({ contextPct }) });
  await loop.runNow("run");
  assert.equal(f.run().loopState, "paused");
  assert.match(f.run().pauseReason!, /context.*measur/i);
  assert.equal(f.calls.length, 0);
  assert.equal(f.rows().length, 1, "no wake was claimed");
  f.refreshContext(5);
  await loop.runNow("run");
  assert.equal(f.calls.length, 1);
  assert.equal(f.run().iteration, 2);
});

for (const hold of [{ pendingReviews: 1 }, { state: "awaiting_input" as const }, { paneDialog: { options: [], highlighted: 0 } }]) test(`human request holds overdue wakes without pausing: ${JSON.stringify(hold)}`, async t => {
  const f = fixture(); const loop = f.loop(); await flush();
  const due = f.run().nextWakeAt;
  f.patch(hold); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, due);
  await loop.stop(); f.advance(400_000); f.loop(); await flush();
  assert.equal(f.calls.length, 0);
  f.patch({ pendingReviews: 0, state: "idle", paneDialog: null });
  // Observation arms a timer, so one fixed sleep can finish before delivery under load.
  await t.waitFor(() => assert.equal(f.calls.length, 1));
});

test("a plan form the operator snoozed holds a resident's due wake, Resume and Run now, and releases them once it is answered", async t => {
  const f = fixture(); const loop = f.loop(); await flush();
  const due = f.run().nextWakeAt;
  // Snoozed: in neither count, so the session is idle and not needs-you, but its plan is unapproved.
  f.patch({ pendingReviews: 0, openQuestions: 0, snoozedPlanForms: 1, state: "idle" }); await flush();
  assert.equal(f.run().loopState, "waiting", "held, not paused");
  assert.equal(f.run().nextWakeAt, due, "the wake is kept for after the plan");
  await loop.stop(); f.advance(400_000); const held = f.loop(); await flush();
  assert.equal(f.calls.length, 0, "the overdue wake is not delivered while the plan is snoozed");
  assert.throws(() => held.resume("run"), /request for you/, "Resume is refused");
  assert.equal(await held.runNow("run"), "queued", "Run now waits behind the plan");
  assert.equal(f.calls.length, 0);

  // Answered (or back and answered): the count drops and the held wake goes out.
  f.patch({ snoozedPlanForms: 0 });
  await t.waitFor(() => assert.equal(f.calls.length, 1));
});

test("open message-mode questions never hold a resident's wakes, while a call-mode review still does (async-input)", async t => {
  const f = fixture(); const loop = f.loop(); await flush();
  assert.equal(f.session.task?.kind, "resident");
  // Questions the resident filed and kept working past: its cadence carries on regardless.
  f.patch({ openQuestions: 3, state: "idle" }); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.doesNotThrow(() => loop.resume("run"), "Resume is not refused for open questions alone");
  await loop.stop(); f.advance(400_000); f.loop();
  await t.waitFor(() => assert.equal(f.calls.length, 1));

  // A call-mode review beside them still holds the next wake.
  f.complete(); f.patch({ openQuestions: 3, pendingReviews: 1, state: "idle" }); await flush();
  f.advance(4_000_000); await flush();
  assert.equal(f.calls.length, 1, "a call-mode review no longer holds the wake");
});

test("pacing before and during a review survives resolution and completes with the requested delay", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); await loop.runNow("run");
  loop.schedule(f.session, { callId: "before", delaySeconds: 900, reason: "before review" });
  f.patch({ pendingReviews: 2 }); await flush();
  const receipt = loop.schedule(f.session, { callId: "during", delaySeconds: 1200, reason: "during review" });
  assert.equal(receipt.pending, true);
  f.complete(); await flush();
  assert.equal(f.run().nextWakeAt, null);
  f.patch({ pendingReviews: 1 }); await flush(); assert.equal(f.run().nextWakeAt, null);
  f.patch({ pendingReviews: 0 }); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 1_200_000);
  assert.equal(f.run().pauseReason, null);
});

test("operator Pause remains paused after requests resolve and pacing explains how to resume", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.patch({ pendingReviews: 1 }); await flush(); loop.pause("run");
  f.patch({ pendingReviews: 0 }); f.complete(); await flush();
  assert.equal(f.run().loopState, "paused");
  assert.equal(f.run().nextWakeAt, null);
  assert.throws(() => loop.schedule(f.session, { callId: "paused", delaySeconds: 60, reason: "" }), /Resume/);
});

test("detached review continuation preserves pending pacing across restart", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); await loop.runNow("run");
  loop.schedule(f.session, { callId: "before-detach", delaySeconds: 900, reason: "review pacing" });
  f.patch({ pendingReviews: 1 }); await flush(); await loop.stop();
  f.loop(); await flush(); f.patch({ pendingReviews: 0 });
  f.human("review-continuation:resolved"); f.complete(); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 900_000);
});

test("legacy needs-you pauses recover without undoing other pauses", async () => {
  const f = fixture(); state.pauseResident("run", "needs-you");
  f.patch({ pendingReviews: 1 }); const loop = f.loop(); await flush();
  assert.notEqual(f.run().loopState, "paused"); assert.equal(f.calls.length, 0);
  f.patch({ pendingReviews: 0 }); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 300_000);
  loop.pause("run", "Context cannot be measured."); f.complete(); await flush();
  assert.equal(f.run().loopState, "paused");
  assert.throws(() => loop.schedule(f.session, { callId: "guardrail", delaySeconds: 60, reason: "" }), /paused.*Context cannot be measured.*Resume/);
});

test("scheduling directly clears a stale needs-you pause before observation runs", async () => {
  const f = fixture(); state.pauseResident("run", "needs-you");
  const loop = f.loop();
  // Do not yield: startup observation must not clear the pause before schedule sees it.
  assert.equal(f.session.state, "idle");
  assert.equal(f.session.pendingReviews, 0);
  assert.equal(f.run().loopState, "paused");
  assert.equal(f.run().pauseReason, "needs-you");
  assert.equal(f.run().nextWakeAt, null);

  const receipt = loop.schedule(f.session, { callId: "stale-pause", delaySeconds: 900, reason: "reviews resolved" });
  assert.deepEqual(receipt, { callId: "stale-pause", delaySeconds: 900, pending: true, nextWakeAt: null });
  assert.equal(f.run().pauseReason, null);
  assert.notEqual(f.run().loopState, "paused");
  await flush();
  assert.equal(f.run().nextWakeAt, f.now + 900_000);
  assert.equal(f.run().wakeReason, "reviews resolved");
  assert.equal(f.calls.length, 0, "recording pacing does not send an immediate wake");
});

test("pacing during an idle review hold records pending and applies when resolved", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.patch({ pendingReviews: 1 }); await flush();
  const receipt = loop.schedule(f.session, { callId: "idle-held", delaySeconds: 900, reason: "held" });
  assert.equal(receipt.pending, true); assert.equal(receipt.nextWakeAt, null);
  f.patch({ pendingReviews: 0 }); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 900_000);
});

test("a fresh idle pacing call supersedes a held request before observation catches up", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.patch({ pendingReviews: 1 }); await flush();
  loop.schedule(f.session, { callId: "held-old", delaySeconds: 900, reason: "held" });
  f.patch({ pendingReviews: 0 });
  loop.schedule(f.session, { callId: "idle-new", delaySeconds: 600, reason: "new" });
  await flush();
  assert.equal(f.run().nextWakeAt, f.now + 600_000);
  assert.equal(f.run().wakeReason, "new");
});

test("a review without agent pacing uses the profile default after turn completion", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); await loop.runNow("run");
  f.patch({ pendingReviews: 1 }); f.complete(); await flush();
  assert.equal(f.run().nextWakeAt, null);
  f.patch({ pendingReviews: 0 }); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 300_000);
});

test("Run now behind a busy resident queues, lets the turn in progress finish first, then wakes once", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.human(); await flush();
  assert.equal(await loop.runNow("run"), "queued");
  const queuedAt = f.now; f.advance(1000);
  assert.equal(await loop.runNow("run"), "queued", "a second press keeps the first request");
  assert.equal(f.run().runRequestedAt, queuedAt);
  assert.equal(residentRunSummary(f.run())!.runRequestedAt, queuedAt, "every surface reads the queued run from the summary");
  assert.deepEqual(f.calls, [], "the human turn keeps priority");
  f.complete(); await flush();
  assert.equal(f.calls.length, 1); assert.match(f.calls[0]!, /mission-resident:run:2/);
  assert.equal(f.rows()[1]!.trigger, "run_now");
  assert.equal(f.run().runRequestedAt, null);
  f.complete(); await flush();
  assert.equal(f.calls.length, 1, "one queued request is spent by one wake");
  assert.equal(f.run().nextWakeAt, f.now + 300_000, "the ordinary cadence resumes after it");
});

test("a pause drops a queued run, and Run now on a paused busy resident resumes and queues", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.human(); await flush();
  await loop.runNow("run"); loop.pause("run");
  assert.equal(f.run().runRequestedAt, null);
  f.complete(); await flush(); assert.deepEqual(f.calls, []);
  f.human(); await flush();
  assert.equal(await loop.runNow("run"), "queued");
  assert.equal(f.run().loopState, "working"); assert.equal(f.run().pauseReason, null);
  f.complete(); await flush(); assert.equal(f.calls.length, 1);
  assert.throws(() => loop.cancelRunNow("run"), /No queued run to cancel/);
});

test("Run now that meets a human turn starting inside the wake is queued, not dropped", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  // Idle when Run now checks; a human turn begins by the time the wake refreshes the session.
  f.onRefresh(() => { f.onRefresh(null); f.human(); });
  assert.equal(await loop.runNow("run"), "queued", "the answer reports what actually happened");
  assert.deepEqual(f.calls, []);
  assert.notEqual(f.run().runRequestedAt, null);
  f.complete(); await flush();
  assert.equal(f.calls.length, 1); assert.match(f.calls[0]!, /mission-resident:run:2/);
  assert.equal(f.run().runRequestedAt, null);
});

for (const idleWhileDown of [false, true]) test(`a queued Run now survives a daemon restart and runs exactly once (${idleWhileDown ? "turn finished while down" : "turn finishes after restart"})`, async () => {
  const f = fixture(); const first = f.loop(); await flush();
  f.human(); await flush();
  assert.equal(await first.runNow("run"), "queued");
  await first.stop();
  if (idleWhileDown) f.complete();
  const second = f.loop(); await flush();
  if (!idleWhileDown) { assert.deepEqual(f.calls, [], "still behind the turn in progress"); f.complete(); await flush(); }
  assert.equal(f.calls.length, 1); assert.match(f.calls[0]!, /mission-resident:run:2/);
  assert.equal(f.rows()[1]!.trigger, "run_now");
  assert.equal(f.run().runRequestedAt, null);
  f.complete(); await flush();
  await second.stop(); f.loop(); await flush();
  assert.equal(f.calls.length, 1, "neither the next completion nor another restart repeats it");
});

for (const outcome of ["measured", "failed"] as const) test(`a queued Run now outlives a human turn that preempts its ${outcome} compaction`, async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.human(); await flush();
  assert.equal(await loop.runNow("run"), "queued");
  f.patch({ meta: meta({ contextPct: 80 }) });
  // The queued run starts compacting, and a human message lands during it.
  f.setCompact(async () => {
    f.calls.push("compact"); f.human();
    if (outcome === "failed") throw new CompactionError(STALLED);
    return 5;
  });
  f.complete(); await flush();
  assert.deepEqual(f.calls, ["compact"], "the human turn goes first");
  assert.notEqual(f.run().runRequestedAt, null, "the request is put back, not spent");
  assert.equal(f.run().loopState, "working");
  f.setCompact(async () => { f.calls.push("compact"); return 5; });
  f.complete(); await flush();
  assert.match(f.calls.at(-1)!, /mission-resident:run:2/, "the queued run follows the human turn");
  assert.equal(f.run().runRequestedAt, null);
});

test("Run now waits behind an open request for the operator", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.patch({ pendingReviews: 1 }); await flush();
  assert.equal(await loop.runNow("run"), "queued");
  await flush(); assert.deepEqual(f.calls, []);
  f.patch({ pendingReviews: 0 }); await flush();
  assert.equal(f.calls.length, 1);
});

const STALLED = "Compaction made no progress for 10 minutes and was interrupted.";
test("a failed compaction retries on a backoff, pauses once retries are spent, and Resume or a success resets it", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); f.patch({ meta: meta({ contextPct: 80 }) });
  let fail = true;
  f.setCompact(async () => { f.calls.push("compact"); if (fail) throw new CompactionError(STALLED); return 5; });
  for (const [retry, delayMs, wait] of [[1, 60_000, "1m"], [2, 300_000, "5m"], [3, 900_000, "15m"]] as const) {
    await loop.runNow("run");
    assert.equal(f.run().loopState, "waiting", `retry ${retry} waits instead of pausing`);
    assert.equal(f.run().nextWakeAt, f.now + delayMs);
    assert.equal(f.run().wakeReason, `${STALLED} Retrying in ${wait} (retry ${retry} of 3).`);
  }
  await loop.runNow("run");
  assert.equal(f.run().loopState, "paused");
  assert.equal(f.run().pauseReason, `${STALLED} Paused after 4 compaction attempts. Resume to try again.`);
  assert.equal(f.run().iteration, 1, "no failed compaction counts as an iteration");
  assert.deepEqual(f.calls, ["compact", "compact", "compact", "compact"]);
  loop.resume("run");
  await loop.runNow("run");
  assert.match(f.run().wakeReason!, /\(retry 1 of 3\)/, "Resume starts a fresh set of retries");
  fail = false; await loop.runNow("run");
  assert.match(f.calls.at(-1)!, /mission-resident:run:2/, "a measured compaction sends the wake");
  fail = true; f.complete(); f.patch({ meta: meta({ contextPct: 80 }) }); await loop.runNow("run");
  assert.match(f.run().wakeReason!, /\(retry 1 of 3\)/, "a success resets the count");
});

test("each scheduled compaction retry fires on its own at its backoff, with no operator action", async (t) => {
  const f = fixture(); const loop = f.loop(); await flush(); f.patch({ meta: meta({ contextPct: 80 }) }); await flush();
  f.setCompact(async () => { f.calls.push("compact"); throw new CompactionError(STALLED); });
  // From here the loop's own wake timers are driven by hand. `flush` waits on a timer itself,
  // so settling uses immediates, which are not mocked.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  await loop.runNow("run"); await settle();
  assert.deepEqual(f.calls, ["compact"], "the one manual action: the first attempt");
  for (const [delayMs, retry, next] of [[60_000, 1, "Retrying in 5m (retry 2 of 3)."], [300_000, 2, "Retrying in 15m (retry 3 of 3)."]] as const) {
    await elapse(delayMs - 1);
    assert.equal(f.calls.length, retry, `retry ${retry} waits for its full backoff`);
    await elapse(1);
    assert.equal(f.calls.length, retry + 1, `retry ${retry} fires from the loop's own timer`);
    assert.ok(f.run().wakeReason!.endsWith(next));
  }
  await elapse(900_000 - 1);
  assert.equal(f.calls.length, 3);
  await elapse(1);
  assert.equal(f.calls.length, 4, "the last retry fires too");
  assert.equal(f.run().loopState, "paused");
  assert.equal(f.run().pauseReason, `${STALLED} Paused after 4 compaction attempts. Resume to try again.`);
  await elapse(3_600_000);
  assert.equal(f.calls.length, 4, "a paused resident schedules nothing more");
  assert.equal(f.run().iteration, 1);
});

test("a compaction retry keeps its backoff when a chosen wake time would move an ordinary wake", async (t) => {
  // Copilot's daily wake moves an ordinary wake to its chosen time, a day away here.
  const f = fixture({}, true, undefined, undefined, { wakeAt: (_run, dueAt) => dueAt + 86_400_000 });
  const loop = f.loop(); await flush(); f.patch({ meta: meta({ contextPct: 80 }) }); await flush();
  f.setCompact(async () => { f.calls.push("compact"); throw new CompactionError(STALLED); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  await loop.runNow("run"); await settle();
  assert.deepEqual(f.calls, ["compact"]);
  await elapse(60_000);
  assert.equal(f.calls.length, 2, "the retry fires after its 60-second backoff, not at the chosen time");
});

test("a compaction that could not be interrupted pauses at once", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); f.patch({ meta: meta({ contextPct: 80 }) });
  f.setCompact(async () => { throw new CompactionError("Compaction made no progress for 10 minutes and could not be interrupted: gone", false); });
  await loop.runNow("run");
  assert.equal(f.run().loopState, "paused");
  assert.equal(f.run().pauseReason, "Compaction made no progress for 10 minutes and could not be interrupted: gone Resume to try again.");
});

test("a retry waits for the interrupted compaction turn to unwind and counts its delay from that completion", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); f.patch({ meta: meta({ contextPct: 80 }) });
  f.setCompact(async () => {
    // The driver's own `/compact` turn is still closing when the stall rejects.
    f.patch({ state: "working", workCycle: { ...f.session.workCycle!, active: true, generation: f.session.workCycle!.generation + 1, completedAt: null } });
    throw new CompactionError(STALLED);
  });
  await loop.runNow("run");
  assert.equal(f.run().loopState, "waiting", "the compaction's own turn is not mistaken for a human");
  assert.equal(f.run().nextWakeAt, null);
  assert.match(f.run().wakeReason!, /Retrying in 1m/);
  f.advance(5_000); f.complete(); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 60_000, "the backoff, not the 5-minute cadence");
  assert.equal(f.run().wakeReason, `${STALLED} Retrying in 1m (retry 1 of 3).`);
});

test("a human turn delivered during a failing compaction keeps precedence over the retry", async () => {
  const f = fixture(); const loop = f.loop(); await flush(); f.patch({ meta: meta({ contextPct: 80 }) });
  f.setCompact(async () => { f.human(); throw new CompactionError(STALLED); });
  await loop.runNow("run");
  assert.equal(f.run().loopState, "working"); assert.equal(f.run().wakeReason, null);
  f.complete(); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 300_000);
});

test("a stalled compaction interrupts its driver turn and rejects as retryable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const interrupted: string[] = [];
  const completion = new CompactionCompletion(600_000);
  const stalled = completion.begin(async () => { interrupted.push("interrupt"); completion.finish(); });
  t.mock.timers.tick(600_000);
  await assert.rejects(stalled, (error: unknown) => error instanceof CompactionError && error.retryable &&
    error.message === STALLED);
  assert.deepEqual(interrupted, ["interrupt"], "the interrupted turn's own result cannot replace the stall");
  const refused = completion.begin(async () => { throw new Error("pipe closed"); });
  t.mock.timers.tick(600_000);
  await assert.rejects(refused, (error: unknown) => error instanceof CompactionError && !error.retryable &&
    /could not be interrupted: pipe closed/.test(error.message));
  // An interrupt the hung CLI never acknowledges is bounded too, and not retryable: the
  // `/compact` turn may still be open.
  const silent = completion.begin(() => new Promise<void>(() => {}));
  t.mock.timers.tick(600_000);
  let settled = false;
  const silentRejection = assert.rejects(silent, (error: unknown) => error instanceof CompactionError && !error.retryable &&
    error.message === "Compaction made no progress for 10 minutes and could not be interrupted: the interrupt was not acknowledged")
    .finally(() => { settled = true; });
  t.mock.timers.tick(29_999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, "the interrupt gets its full 30 seconds");
  t.mock.timers.tick(1);
  await silentRejection;
  const healthy = completion.begin(async () => { throw new Error("never"); });
  completion.observe(494, 1_000_000); completion.finish();
  assert.deepEqual(await healthy, { contextTokens: 494, contextWindow: 1_000_000 });
});

test("the stall bound reads its override and keeps a ten-minute default", () => {
  assert.equal(compactionStallMs(undefined), 600_000);
  assert.equal(compactionStallMs(""), 600_000);
  assert.equal(compactionStallMs("-5"), 600_000);
  assert.equal(compactionStallMs("1.5"), 600_000);
  assert.equal(compactionStallMs("2000"), 2_000);
});

test("the first wake after a compaction restates the standing task verbatim, once, after a mission-preserving /compact", async () => {
  const sharedInstructions = "Keep the operator's launch-time priorities in view.";
  const f = fixture({ compactionFocus: "Keep the release list." }, true, undefined, undefined, { sharedInstructions });
  const loop = f.loop(); await flush();
  f.patch({ meta: meta({ contextPct: 80 }) });
  await loop.runNow("run");
  assert.deepEqual(f.focuses, [`${RESIDENT_COMPACTION_FOCUS} Keep the release list.`], "the built-in focus leads, the profile's follows");
  assert.equal(f.calls[0], "compact");
  const restated = f.calls[1]!;
  assert.equal(restated, state.residentWakeTurn("run", 2, f.settings.loop.prompt, residentStandingRestatement(f.run(), undefined, sharedInstructions)));
  assert.ok(restated.startsWith(`${residentWakeMarker("run", 2)}\n${RESIDENT_RESTATEMENT_HEADING}\n\n`));
  assert.ok(restated.includes(residentStandingSection(f.run(), sharedInstructions)), "the run's whole resident section, not a summary of it");
  assert.ok(restated.includes(`## Standing instructions for residents\n\n${sharedInstructions}`));
  assert.ok(restated.includes("## Resident role: Observer\n\nObserve"), "read from the run's pinned Persona snapshot");
  assert.ok(restated.endsWith(`\n\n---\n\n${f.settings.loop.prompt}`), "the loop prompt still closes the wake");
  assert.equal(f.rows()[1]!.wake_text, restated, "the exact text is recorded for confirmation and presentation");
  assert.equal(f.rows()[1]!.reanchor_epoch, 1);
  assert.deepEqual(epochs(), { compaction_epoch: 1, reanchored_epoch: 1 }, "one compaction, counted once");
  assert.equal(state.residentRestatementOwed("run"), false);
  assert.equal(f.run().iteration, 2, "compaction is still not an iteration; the restated wake is");

  f.complete(); await flush();
  f.patch({ meta: meta({ contextPct: 5 }) });
  await loop.runNow("run");
  assert.equal(f.calls[2], `${residentWakeMarker("run", 3)}\n${f.settings.loop.prompt}`, "one restatement per compaction");
  assert.equal(f.rows()[2]!.wake_text, null);
});

test("a resident with attached repositories is told where they are again in the first wake after a compaction", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.setTask({
    repoRoot: "/repo", worktreePath: "/trees/primary", branch: "harness/watcher",
    extraRepos: [{ repoRoot: "/work/contracts", worktreePath: "/trees/contracts", branch: "harness/watcher", provider: null, worktreeLeaseId: null, baseSha: null, prUrl: null, prState: null, mergedAt: null }],
  });
  f.patch({ meta: meta({ contextPct: 80 }) });
  await loop.runNow("run");
  assert.equal(f.calls[0], "compact");
  const delivered = f.calls[1]!;
  // Observed on the wake the loop actually sent, not composed by the test.
  assert.ok(delivered.includes("## Repositories for this task"), delivered);
  assert.ok(delivered.includes("- /trees/contracts - from /work/contracts, on branch harness/watcher"), "the attached worktree path is delivered");
  assert.ok(delivered.includes("- /trees/primary - PRIMARY (your working directory), from /repo"), "beside the primary's");
  assert.ok(delivered.indexOf(residentStandingSection(f.run())) < delivered.indexOf("## Repositories for this task"), "after the resident section");
  assert.ok(delivered.endsWith(`\n\n---\n\n${f.settings.loop.prompt}`), "the loop prompt still closes the wake");
  assert.equal(f.rows()[1]!.wake_text, delivered, "the exact text, manifest included, is recorded for confirmation");

  // An ordinary wake carries no manifest: it rides only with a restatement.
  f.complete(); await flush();
  f.patch({ meta: meta({ contextPct: 5 }) });
  await loop.runNow("run");
  assert.equal(f.calls[2], `${residentWakeMarker("run", 3)}\n${f.settings.loop.prompt}`);
});

const epochs = () => ({ ...openDb().prepare("SELECT compaction_epoch, reanchored_epoch FROM resident_runs WHERE id = 'run'").get() });

test("the driver's boundary is the one record of a compaction: completing the loop's compaction records nothing itself", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  // A measured result with no boundary announced: completion settles loop state and generation only.
  f.setCompact(async () => { f.calls.push("compact"); return 5; });
  f.patch({ meta: meta({ contextPct: 80 }) });
  await loop.runNow("run");
  assert.equal(f.calls[0], "compact");
  assert.equal(f.run().loopState, "working", "completion still released the wake");
  assert.deepEqual(epochs(), { compaction_epoch: 0, reanchored_epoch: 0 });
  assert.equal(f.calls[1], `${residentWakeMarker("run", 2)}\n${f.settings.loop.prompt}`);
});

test("a compaction the loop did not start is restated on the next wake, and only a delivered restatement settles it", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.compacted();
  assert.equal(state.residentRestatementOwed("run"), true, "the harness's own compaction is recorded against the run");
  f.setSend("null"); await loop.runNow("run");
  assert.equal(f.rows()[1]!.delivery, "released");
  assert.equal(state.residentRestatementOwed("run"), true, "a released wake never reached the agent");
  f.setSend("accept"); await loop.runNow("run");
  assert.ok(!f.calls.includes("compact"), "context below the threshold starts no compaction of its own");
  assert.equal(f.calls[0], state.residentWakeTurn("run", 3, f.settings.loop.prompt, residentStandingRestatement(f.run())));
  assert.equal(state.residentRestatementOwed("run"), false);
});

test("an unconfirmed restated wake leaves the restatement owed, and the next eligible wake restates the mission", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.compacted();
  // The driver takes the bytes and then loses the acknowledgement: delivery cannot be proven.
  f.setSend("driver_throw"); await loop.runNow("run");
  const uncertain = f.rows()[1]!;
  assert.equal(uncertain.delivery, "unconfirmed");
  assert.equal(uncertain.reanchor_epoch, 1, "the uncertain wake was the one carrying the restatement");
  assert.equal(f.calls[0], uncertain.wake_text);
  assert.equal(f.run().pauseReason, "wake delivery unconfirmed");
  assert.equal(state.residentRestatementOwed("run"), true, "an unconfirmed restatement may never have reached the agent");

  f.setSend("accept"); loop.resume("run"); await loop.runNow("run");
  assert.equal(f.calls[1], state.residentWakeTurn("run", 3, f.settings.loop.prompt, residentStandingRestatement(f.run())),
    "the next eligible wake restates the mission again");
  assert.equal(f.rows()[2]!.delivery, "sent");
  assert.equal(state.residentRestatementOwed("run"), false, "only that delivered restatement settles it");
});

test("a compaction during a restated wake's own turn is owed again; an ended run records nothing", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.compacted();
  const claim = state.claimResidentWake("run", "loop", 0, f.now, "native", "RESTATED");
  f.compacted();
  state.settleResidentClaim(claim!, "sent", f.now);
  assert.equal(state.residentRestatementOwed("run"), true, "the second compaction came after the restatement was composed");
  await loop.stop();
  store.endResidentRun("run", f.now);
  assert.equal(state.markResidentCompacted("run"), false);
});

test("restart confirms a restated wake by its recorded text, and the dashboard draws the whole restated turn", async () => {
  const f = fixture();
  state.completeResidentGeneration("run", 1, f.now);
  assert.equal(state.markResidentCompacted("run"), true);
  const text = state.residentWakeTurn("run", 2, f.settings.loop.prompt, "RESTATED ROLE");
  assert.equal(state.claimResidentWake("run", "run_now", 0, f.now, f.session.agentSessionId, "RESTATED ROLE")!.wake_text, text);
  f.transcript(text);
  const loop = f.loop(); await flush(); await loop.stop();
  const row = f.rows().find(r => r.seq === 2)!;
  assert.equal(row.delivery, "sent", "the restated text is the marker evidence, not marker plus loop prompt");
  assert.equal(f.run().pauseReason, null);
  assert.equal(state.residentRestatementOwed("run"), false);
  assert.deepEqual(f.calls, [], "nothing is resent");

  assert.equal(row.message_id, "wake-turn", "recovery binds the same turn that confirmed delivery");
  const message: TranscriptMessage = { id: "wake-turn", role: "user", text, tools: [], ts: f.now };
  const conversation = { key: f.session.agentSessionId!, transcript: null };
  assert.equal(state.residentWakePresentation(message, conversation), `RESTATED ROLE\n\n${f.settings.loop.prompt}`);
  assert.equal(state.residentWakePresentation({ ...message, id: "copied-turn" }, conversation), null, "a later human copy stays human");
  f.advance(1); f.loop(); await flush();
  assert.equal(f.run().iteration, 2);
  assert.deepEqual(f.calls, [], "a second recovery does not send or count the wake again");
});

// Active hours. 1_800_000_000_000 is Friday 2027-01-15 08:00 UTC: an hour before a Mon-Fri
// 09:00-17:00 UTC window opens.
const FRIDAY_0800_UTC = 1_800_000_000_000;
const HOUR = 3_600_000;
const WORKDAY = { enabled: true, days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00", timeZone: "UTC" };

test("outside active hours a due wake is held until the window opens, then the loop runs as usual", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const f = fixture({}, true, WORKDAY, FRIDAY_0800_UTC);
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  f.loop(); await settle();
  assert.equal(f.run().nextWakeAt, FRIDAY_0800_UTC + 300_000, "the wake stays due at its cadence; nothing durable moves");
  await elapse(HOUR - 1);
  assert.deepEqual(f.calls, [], "asleep: no loop prompt and no compaction before 09:00");
  assert.equal(f.run().loopState, "waiting", "the resident is still running, not paused");
  await elapse(1);
  assert.equal(f.calls.length, 1, "the window opens and the held wake goes out once");
  assert.match(f.calls[0]!, /mission-resident:run:2/);

  // Inside the window the ordinary cadence applies.
  f.complete(); await settle();
  await elapse(300_000);
  assert.equal(f.calls.length, 2);

  // A turn finishing at 16:58 is due at 17:03, after the window closes: it sleeps through the
  // weekend and goes out on Monday at 09:00.
  await elapse(8 * HOUR - 300_000 - 2 * 60_000);
  f.complete(); await settle();
  const monday = FRIDAY_0800_UTC + 3 * 24 * HOUR + HOUR;
  await elapse(monday - f.now - 1);
  assert.equal(f.calls.length, 2, "nothing is sent overnight or over the weekend");
  await elapse(1);
  assert.equal(f.calls.length, 3, "Monday's window opens the held wake");
});

test("Run now is the operator's own and wakes a sleeping resident at once", async () => {
  const f = fixture({}, true, WORKDAY, FRIDAY_0800_UTC); const loop = f.loop(); await flush();
  assert.equal(await loop.runNow("run"), "started");
  assert.equal(f.calls.length, 1);
});

test("Run now wakes a sleeping fallback resident without attempting to return to primary", async () => {
  let returns = 0;
  const f = fixture({}, true, WORKDAY, FRIDAY_0800_UTC, {
    execution: { agent: "claude", fallback: { agent: "codex", model: "gpt-5.6-terra", effort: "medium" } },
    returnToPrimary: async () => { returns += 1; return false; },
  });
  openDb().prepare("UPDATE resident_runs SET execution_slot = 'fallback' WHERE id = 'run'").run();
  const loop = f.loop();
  await flush();
  assert.equal(f.run().executionSlot, "fallback");
  assert.equal(f.run().nextWakeAt, FRIDAY_0800_UTC + 300_000);
  assert.deepEqual(f.calls, []);

  assert.equal(await loop.runNow("run"), "started");
  assert.equal(f.calls.length, 1, "the manual wake is delivered outside active hours");
  assert.equal(returns, 0);
  assert.equal(f.run().executionSlot, "fallback");
  assert.equal(f.rows().at(-1)?.trigger, "run_now");
});

test("a resident with active hours is told them, and one without is told nothing", async () => {
  const { activeHoursContributor } = await import("../src/server/residents/launch.ts");
  const f = fixture({}, true, WORKDAY, FRIDAY_0800_UTC);
  const told = activeHoursContributor.contribute({ run: f.run(), agent: "claude", runtime: "sdk" }).standingInstructions!;
  assert.match(told, /^### Active hours\n\nYour profile sets active hours: Mon–Fri, 09:00–17:00 \(UTC\)\. The loop wakes you only inside them\. Outside them you sleep: /);
  assert.match(told, /A message from the operator still reaches you at any time\.$/);
  assert.match(residentStandingSection(f.run()), /### Active hours/, "the restatement after compaction carries it too");
  openDb().exec("DELETE FROM resident_runs; DELETE FROM resident_profile_revisions; DELETE FROM resident_profiles;");
  const plain = fixture();
  assert.deepEqual(activeHoursContributor.contribute({ run: plain.run(), agent: "claude", runtime: "sdk" }), {});
  assert.doesNotMatch(residentStandingSection(plain.run()), /Active hours/);
});

test("a wake held for a start time the spring clock change skips goes out at 03:00, not an hour early", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  // Sunday 2026-03-08, 00:30 EST in New York; the window is 02:30-03:30, and 02:30 never happens.
  const start = Date.parse("2026-03-08T05:30:00Z");
  const f = fixture({}, true, { enabled: true, days: [0], start: "02:30", end: "03:30", timeZone: "America/New_York" }, start);
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  f.loop(); await settle();
  const opens = Date.parse("2026-03-08T07:00:00Z");
  await elapse(Date.parse("2026-03-08T06:30:00Z") - f.now);
  assert.deepEqual(f.calls, [], "01:30 EST, the hour-early resolution of 02:30, sends nothing");
  await elapse(opens - f.now - 1);
  assert.deepEqual(f.calls, [], "nothing before the clock jumps to 03:00 EDT");
  await elapse(1);
  assert.equal(f.calls.length, 1, "the held wake goes out at 03:00 EDT");
});

test("in a UTC+13 zone too, a wake held for a skipped start goes out at the jump, not an hour early", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  // Auckland, Sunday 2026-09-27 00:30 NZST; the window is 02:30-04:00 and 02:30 never happens.
  const f = fixture({}, true, { enabled: true, days: [0], start: "02:30", end: "04:00", timeZone: "Pacific/Auckland" }, Date.parse("2026-09-26T12:30:00Z"));
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  f.loop(); await settle();
  const jump = Date.parse("2026-09-26T14:00:00Z");
  await elapse(Date.parse("2026-09-26T13:30:00Z") - f.now);
  assert.deepEqual(f.calls, [], "01:30 NZST, an hour before the chosen opening, sends nothing");
  await elapse(jump - f.now - 1);
  assert.deepEqual(f.calls, []);
  await elapse(1);
  assert.equal(f.calls.length, 1, "the held wake goes out at 03:00 NZDT");
});

test("a sleeping resident whose context is over the threshold does not compact until its window opens", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const f = fixture({}, true, WORKDAY, FRIDAY_0800_UTC);
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  f.loop(); await settle();
  // 80% is over the profile's 70% threshold: an awake wake would compact before it sends.
  f.patch({ meta: meta({ contextPct: 80 }) }); await settle();
  assert.equal(f.run().nextWakeAt, FRIDAY_0800_UTC + 300_000, "the wake is due at 08:05, outside the 09:00-17:00 window");
  await elapse(HOUR - 1);
  assert.deepEqual(f.calls, [], "asleep: no compaction and no loop prompt, though compaction is due");
  assert.deepEqual(f.focuses, [], "the harness was never asked to compact");
  assert.equal(f.run().loopState, "waiting", "never entered compacting while asleep");
  await elapse(1);
  assert.equal(f.calls[0], "compact", "the window opens: compaction first, as for any wake over the threshold");
  assert.match(f.calls[1]!, /mission-resident:run:2/, "then the held wake goes out");
  assert.equal(f.calls.length, 2);
});

test("a window that closes while a wake waits its turn to send releases it; the wake waits for the next window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  // Friday 16:50 UTC: the 16:55 wake is inside the 09:00-17:00 window and is claimed there.
  const f = fixture({}, true, WORKDAY, FRIDAY_0800_UTC + 8 * HOUR + 50 * 60_000);
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  f.loop(); await settle();
  // The session chain holds the send for ten minutes, past the 17:00 close.
  f.onSendWait(() => { f.onSendWait(null); f.advance(10 * 60_000); });
  t.mock.timers.tick(300_000); f.advance(300_000); await settle();
  assert.equal(f.calls.filter((call) => call.includes("mission-resident:")).length, 0, "no loop prompt after the window closed");
  assert.equal(f.rows().at(-1)?.delivery, "released", "the claim is released, not counted as sent");
  assert.equal(f.run().loopState, "waiting", "the resident sleeps; it is not paused");
  const monday = FRIDAY_0800_UTC + 3 * 24 * HOUR + HOUR;
  await elapse(monday - f.now - 1);
  assert.equal(f.calls.filter((call) => call.includes("mission-resident:")).length, 0, "nothing over the weekend");
  await elapse(1);
  assert.match(f.calls.at(-1)!, /mission-resident:/, "the held wake goes out when Monday's window opens");
});

test("a window that closes while a compaction runs sends no wake after it; the wake waits for the next window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  // Friday 16:50 UTC: the 16:55 wake is inside the 09:00-17:00 window, but compaction is due.
  const f = fixture({}, true, WORKDAY, FRIDAY_0800_UTC + 8 * HOUR + 50 * 60_000);
  const elapse = async (ms: number) => { f.advance(ms); t.mock.timers.tick(ms); await settle(); };
  f.loop(); await settle();
  f.patch({ meta: meta({ contextPct: 80 }) }); await settle();
  // The compaction takes ten minutes and finishes at 17:05, after the window has closed.
  f.setCompact(async () => { f.calls.push("compact"); f.advance(10 * 60_000); return 5; });
  t.mock.timers.tick(300_000); f.advance(300_000); await settle();
  assert.deepEqual(f.calls, ["compact"], "compacted while awake, but no loop prompt after the window closed");
  assert.equal(f.run().loopState, "waiting", "the resident sleeps; it is not paused");
  assert.equal(f.published.at(-1)?.loopState, "waiting", "the live surfaces are told it is waiting, not left showing compacting");
  const monday = FRIDAY_0800_UTC + 3 * 24 * HOUR + HOUR;
  await elapse(monday - f.now - 1);
  assert.equal(f.calls.filter((call) => call.includes("mission-resident:")).length, 0, "nothing over the weekend");
  await elapse(1);
  assert.match(f.calls.at(-1)!, /mission-resident:run:2/, "the held wake goes out when Monday's window opens");
});

test("an idle resident refuses a new Run now request during live drain", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  const f = fixture();
  const loop = f.loop();
  t.mock.method(liveRun, "allowsStart", () => false);
  await assert.rejects(loop.runNow("run"), /draining/);
  assert.deepEqual(f.calls, []);
  assert.equal(f.run().runRequestedAt, null);
});

test("a resident turn that completes during drain still persists its next wake", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  const f = fixture();
  const loop = f.loop();
  await flush();
  await loop.runNow("run");
  loop.schedule(f.session, { callId: "drain", delaySeconds: 1200, reason: "wait for deployment" });
  t.mock.method(liveRun, "allowsStart", () => false);
  f.advance(40_000);
  f.complete();
  await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, f.now + 1_200_000);
  assert.equal(f.run().wakeReason, "wait for deployment");
  assert.equal(f.calls.length, 1);
});

test("a resident send refused at the final admission check keeps the queued wake", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const f = fixture();
  const loop = f.loop();
  await flush();
  f.setSend("draining");
  f.onSendWait(() => { admitting = false; });

  assert.equal(await loop.runNow("run"), "queued");
  assert.equal(f.rows().at(-1)?.delivery, "released");
  assert.notEqual(f.run().runRequestedAt, null);
  assert.equal(f.run().pauseReason, null);
  assert.deepEqual(f.calls, []);
});

test("drain between Run now and wake keeps the idle resident request queued", async (t) => {
  const { liveRun } = await import("../src/server/live-run.ts");
  const f = fixture();
  const loop = f.loop();
  let checks = 0;
  t.mock.method(liveRun, "allowsStart", () => ++checks === 1);
  assert.equal(await loop.runNow("run"), "queued");
  assert.deepEqual(f.calls, []);
  assert.notEqual(f.run().runRequestedAt, null);
});

test("a resident compaction refused at the live deadline remains owed without a failure or pause", async (t) => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const f = fixture();
  f.patch({ meta: meta({ contextPct: 95 }) });
  f.setCompact(async () => { admitting = false; throw new LiveRunDraining(); });
  const loop = f.loop();
  const claims = f.rows().length;
  await loop.runNow("run");
  assert.equal(f.focuses.length, 1, "the resident reached the compaction boundary");
  assert.equal(f.run().loopState, "waiting");
  assert.equal(openDb().prepare("SELECT compaction_failures FROM resident_runs WHERE id = ?").get("run")?.compaction_failures, 0);
  assert.equal(f.run().pauseReason, null);
  assert.equal(f.rows().length, claims, "no wake was claimed after expiry");
  assert.notEqual(f.run().runRequestedAt, null, "the operator's Run now request remains owed");
});

test("live drain does not restore Run now after an operator pauses the resident", async (t) => {
  const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const f = fixture();
  f.patch({ meta: meta({ contextPct: 95 }) });
  const loop = f.loop();
  f.setCompact(async () => {
    loop.pause("run", "Paused by operator");
    admitting = false;
    throw new LiveRunDraining();
  });
  await loop.runNow("run");
  assert.equal(f.run().loopState, "paused");
  assert.equal(f.run().runRequestedAt, null);
  assert.equal(f.run().pauseReason, "Paused by operator");
});

// ---- on call: the loop turned off ----

test("on call: the opening turn stands by, no cadence ever wakes it, and Run now and pacing are refused", async () => {
  const f = fixture({ enabled: false, delaySeconds: 1, minDelaySeconds: 1 }); const loop = f.loop(); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, null, "nothing is scheduled after the opening turn");
  f.advance(3_600_000); f.patch({}); await flush();
  assert.deepEqual(f.calls, [], "no loop prompt is ever sent");
  await assert.rejects(loop.runNow("run"), /loop is off/);
  assert.throws(() => loop.schedule(f.session, { delaySeconds: 60, reason: "check CI", callId: "c1" }), /Your loop is off/);
  assert.throws(() => state.paceResident("run", { delaySeconds: 60, reason: "", callId: "c2" }, 1, f.now), /Your loop is off/);
  assert.equal(f.run().iteration, 1, "only the launch counted");
});

test("on call: a human turn is answered and the resident stands by again, without a wake or an iteration", async () => {
  const f = fixture({ enabled: false }); f.loop(); await flush();
  f.human(); await flush();
  assert.equal(f.run().loopState, "working");
  f.complete(); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, null);
  assert.equal(f.run().iteration, 1);
  assert.deepEqual(f.calls, []);
  assert.equal(f.rows().length, 1, "only the launch row");
});

test("on call: a turn ending above the threshold compacts once while idle, and the next human message carries the restatement", async () => {
  const f = fixture({ enabled: false }); const loop = f.loop(); await flush();
  f.human("first"); f.patch({ meta: meta({ contextPct: 85 }) }); f.complete(); await flush(); await flush();
  assert.deepEqual(f.calls, ["compact"], "compacted, and no loop prompt followed");
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, null);
  assert.equal(f.run().iteration, 1, "compaction is not an iteration");
  assert.match(f.focuses[0]!, new RegExp(RESIDENT_COMPACTION_FOCUS.slice(0, 40)));
  f.patch({ meta: meta({ contextPct: 5 }) }); await flush();
  assert.deepEqual(f.calls, ["compact"], "no second compaction for the same turn");
  // The restatement prefaces the operator's next message, and its delivery settles it.
  const preface = loop.prefaceHumanTurn(f.session, "second");
  assert.ok(preface?.startsWith(RESIDENT_RESTATEMENT_HEADING));
  assert.match(preface!, /The operator's message follows\.$/);
  f.human("second"); await flush();
  assert.equal(state.residentRestatementOwed("run"), false);
  assert.equal(loop.prefaceHumanTurn(f.session, "third"), null, "settled: the next message carries none");
});

test("on call: a compaction that leaves context high stands by with a reason, never pauses, and waits for the next message", async () => {
  const f = fixture({ enabled: false }); f.loop(); await flush();
  f.setCompact(async () => { f.calls.push("compact"); return 90; });
  f.human(); f.patch({ meta: meta({ contextPct: 85 }) }); f.complete(); await flush(); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.match(f.run().wakeReason ?? "", /tried again after your next message/);
  f.patch({}); await flush(); await flush();
  assert.deepEqual(f.calls, ["compact"], "no chain of compactions on its own");
  f.human(); f.complete(); await flush(); await flush();
  assert.deepEqual(f.calls, ["compact", "compact"], "the next human turn earns another try");
  f.setCompact(async () => { throw new Error("harness refused"); });
  f.human(); f.complete(); await flush(); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.match(f.run().wakeReason ?? "", /Compaction failed: harness refused/);
});

test("on call: a looping resident's restatement still rides on its wake, never on a human message", async () => {
  const f = fixture(); const loop = f.loop(); await flush();
  f.compacted();
  assert.equal(loop.prefaceHumanTurn(f.session, "human"), null);
});

test("on call: restart recovery stands a compaction it interrupted by, without pausing or sending anything", async () => {
  const f = fixture({ enabled: false }); const first = f.loop(); await flush(); await first.stop();
  state.beginResidentCompaction("run");
  f.advance(3_600_000);
  f.loop(); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().wakeReason, "Compaction interrupted by daemon restart.");
  assert.equal(f.run().nextWakeAt, null);
  assert.deepEqual(f.calls.filter(call => call !== "compact"), []);
});

test("on call: a daemon restart restores a standing-by resident idle, arms no wake and sends nothing", async () => {
  const f = fixture({ enabled: false, delaySeconds: 60, minDelaySeconds: 60 }); const first = f.loop(); await flush();
  f.human(); f.complete(); await flush();
  assert.equal(f.run().loopState, "waiting");
  await first.stop();
  f.advance(3_600_000);
  f.loop(); await flush();
  assert.equal(f.run().loopState, "waiting", "restored standing by, not paused");
  assert.equal(f.run().nextWakeAt, null, "no wake is armed on restore");
  f.advance(3_600_000); f.patch({}); await flush();
  assert.deepEqual(f.calls, [], "nothing is sent after the restore, however long it waits");
  assert.equal(f.run().iteration, 1, "only the launch counted");
  assert.equal(f.rows().length, 1, "no new iteration row");
});

test("on call: a daemon restart never compacts a standing-by resident above the threshold; the next human turn may", async () => {
  // A turn ended above the threshold and its one compaction left context high; then the daemon restarted.
  const f = fixture({ enabled: false }); const first = f.loop(); await flush();
  f.setCompact(async () => { f.calls.push("compact"); return 90; });
  f.human(); f.patch({ meta: meta({ contextPct: 85 }) }); f.complete(); await flush(); await flush();
  assert.deepEqual(f.calls, ["compact"]);
  await first.stop();
  f.advance(3_600_000);
  f.loop(); await flush(); await flush();
  f.patch({}); await flush(); await flush();
  assert.deepEqual(f.calls, ["compact"], "the restart sends nothing, a compaction included");
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, null);
  f.human(); f.complete(); await flush(); await flush();
  assert.deepEqual(f.calls, ["compact", "compact"], "the operator's next turn earns another try");
});

test("on call: idle compaction starts at the threshold, not below it", async () => {
  // The default threshold is 70%: a turn ending at 69% stands by uncompacted; one ending at 70% compacts.
  const f = fixture({ enabled: false }); f.loop(); await flush();
  assert.equal(f.run().settings.loop.contextThreshold, 70);
  f.human("below"); f.patch({ meta: meta({ contextPct: 69 }) }); f.complete(); await flush(); await flush();
  assert.deepEqual(f.calls, [], "69% is below the threshold");
  assert.equal(f.run().loopState, "waiting");
  assert.equal(state.residentRestatementOwed("run"), false, "no compaction, so no restatement is owed");
  f.human("at"); f.patch({ meta: meta({ contextPct: 70 }) }); f.complete(); await flush(); await flush();
  assert.deepEqual(f.calls, ["compact"], "70% meets the threshold");
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, null);
});

test("on call: a capped resident over its caps still resumes, because no guardrail applies while the loop is off", async () => {
  // Over its iteration cap of 1: a looping run's Resume refuses this (see the rolling-window test above).
  const f = fixture({ enabled: false, iterationCap: 1, spendCapUsd: 0.01 }); const loop = f.loop(); await flush();
  const claim = state.claimResidentWake("run", "loop", 0, f.now)!; state.settleResidentClaim(claim, "sent", f.now);
  assert.equal(state.residentGuardrail(f.run(), f.now), null, "no guardrail for an on-call run");
  loop.pause("run");
  assert.doesNotThrow(() => loop.resume("run"));
  await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, null);
});

test("on call: Resume after a pause stands by rather than arming a wake", async () => {
  const f = fixture({ enabled: false }); const loop = f.loop(); await flush();
  loop.pause("run"); loop.resume("run"); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, null);
  assert.deepEqual(f.calls, []);
});

test("a turn refused as too long pauses the loop with its reason, and the next turn that fits resumes it", () => {
  const h = fixture({ enabled: true, delaySeconds: 3600, minDelaySeconds: 60, maxDelaySeconds: 3600 });
  h.loop();
  h.endTurn({ kind: "context_overflow", message: "This turn stopped: the request was about 1,080,117 tokens." });
  assert.equal(h.run().loopState, "paused");
  assert.equal(h.run().pauseReason, RESIDENT_CONTEXT_OVERFLOW_PAUSE_REASON);
  // Another refusal keeps it paused, and an operator's own pause is never taken over by a fit.
  h.endTurn({ kind: "context_overflow", message: "again" });
  assert.equal(h.run().pauseReason, RESIDENT_CONTEXT_OVERFLOW_PAUSE_REASON);
  // A turn that failed for capacity shows nothing about the size: still paused, as its card's
  // explanation still stands (`turnContextNotice`).
  h.endTurn({ kind: "capacity", message: "overloaded" });
  assert.equal(h.run().pauseReason, RESIDENT_CONTEXT_OVERFLOW_PAUSE_REASON);
  // Nor does one that failed for any other reason, as Pi's or agy's ordinary provider errors do.
  h.endTurn({ kind: "failed", message: "Pi turn failed: model access denied" });
  assert.equal(h.run().pauseReason, RESIDENT_CONTEXT_OVERFLOW_PAUSE_REASON);
  h.endTurn(null);
  assert.notEqual(h.run().loopState, "paused", "a turn that fits resumes the loop");
  state.pauseResident("run", RESIDENT_OPERATOR_PAUSE_REASON);
  h.endTurn(null);
  assert.equal(h.run().pauseReason, RESIDENT_OPERATOR_PAUSE_REASON);
});

/**
 * A phone message (Remote Control, D21) reaches a resident as a turn its own CLI runs: the session
 * goes busy and comes back idle, and no `onTurnDelivered` fires, since Mission Control sent nothing.
 * The loop must handle it exactly as it handles a dashboard message.
 */
function phoneTurn(f: ReturnType<typeof fixture>): void {
  const cycle = f.session.workCycle!;
  f.patch({ state: "working", workCycle: { ...cycle, active: true, generation: cycle.generation + 1, completedAt: null } });
}

for (const via of ["dashboard", "phone"] as const) test(`a ${via} message to a looping resident takes precedence over its wake, and its cadence restarts when the turn ends (D21)`, async () => {
  const f = fixture(); f.loop(); await flush();
  assert.ok(f.run().nextWakeAt !== null, "the opening turn scheduled a wake");
  if (via === "dashboard") f.human(); else phoneTurn(f);
  await flush();
  assert.equal(f.run().loopState, "working");
  assert.equal(f.run().nextWakeAt, null, "the turn now holds the wake");
  assert.equal(state.residentTurnOrigin("run"), "human");
  f.advance(600_000); f.patch({}); await flush();
  assert.deepEqual(f.calls, [], "no wake is sent into the running turn");
  f.complete(); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, f.now + 300_000, "a fresh cadence from the end of the turn");
  assert.equal(f.run().iteration, 1, "a message is not an iteration");
  assert.deepEqual(f.calls, []);
});

for (const via of ["dashboard", "phone"] as const) test(`on call: a ${via} message is answered and the resident stands by again, without a wake or an iteration (D21)`, async () => {
  const f = fixture({ enabled: false }); f.loop(); await flush();
  if (via === "dashboard") f.human(); else phoneTurn(f);
  await flush();
  assert.equal(f.run().loopState, "working");
  f.complete(); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, null);
  assert.equal(f.run().iteration, 1);
  assert.deepEqual(f.calls, []);
  assert.equal(f.rows().length, 1, "only the launch row");
});

for (const via of ["dashboard", "phone"] as const) test(`on call: a ${via} message that ends above the threshold compacts once while idle (D21)`, async () => {
  const f = fixture({ enabled: false }); f.loop(); await flush();
  if (via === "dashboard") f.human(); else phoneTurn(f);
  await flush();
  f.patch({ meta: meta({ contextPct: 85 }) }); f.complete(); await flush(); await flush();
  assert.deepEqual(f.calls, ["compact"], "compacted, and no loop prompt followed");
  assert.equal(f.run().loopState, "waiting");
  assert.equal(f.run().nextWakeAt, null);
  assert.equal(f.run().iteration, 1);
});

// The branch that treats an undelivered busy turn as a phone message applies to an on-call,
// non-system resident that is waiting, and to nothing else.

test("a system resident's undelivered turn is not taken as the operator's: its origin still fails closed as a wake (D21)", async () => {
  const copilot = BUILTIN_RESIDENTS.find(p => p.settings.identity.system === true)!;
  const onCall = { ...copilot, settings: { ...copilot.settings, loop: { ...copilot.settings.loop, enabled: false } } };
  const f = fixture(onCall); f.loop(); await flush();
  assert.equal(f.run().loopState, "waiting");
  assert.equal(state.residentTurnOrigin("run"), "wake");
  phoneTurn(f); await flush();
  assert.equal(f.run().loopState, "waiting", "not marked as a human turn");
  assert.equal(state.residentTurnOrigin("run"), "wake");
});

test("a looping resident waiting on a held pacing request keeps it through an undelivered turn (D21)", async () => {
  const f = fixture(); f.loop(); await flush();
  const generation = f.run().consumedGeneration;
  // A compaction retry left while the interrupted turn unwinds: no wake yet, the delay applied
  // from that turn's completion (`retryResidentCompaction`).
  openDb().prepare(`UPDATE resident_runs SET next_wake_at = NULL, wake_request_delay_s = 120,
    wake_request_reason = 'retry', wake_request_generation = ? WHERE id = 'run'`).run(generation);
  phoneTurn(f); await flush();
  assert.equal(f.run().loopState, "waiting", "the on-call branch never touches a looping resident");
  f.complete(); await flush();
  assert.equal(f.run().nextWakeAt, f.now + 120_000, "the held request was applied, not cleared");
});

test("on call: a message's turn is recorded once, however often the busy session is observed (D21)", async () => {
  const f = fixture({ enabled: false }); const loop = f.loop(); await flush();
  // Re-marking a working run would publish it, which the registry echoes back as an observation,
  // in microtasks that never yield to a timer: count across bounded microtask turns only, then
  // stop the loop so a regression fails here instead of spinning.
  const turns = async (n: number) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
  phoneTurn(f); await turns(100);
  const marked = f.published.length;
  const working = f.run().loopState;
  f.patch({}); f.patch({}); await turns(500);
  const after = f.published.length;
  await loop.stop();
  assert.equal(working, "working");
  assert.equal(after, marked, "a working run is not re-marked on every observation");
});
