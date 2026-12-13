import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { ServerEvent, Session, Task } from "../src/shared/types.ts";
import {
  ResidentProfileRevisionSchema,
  type ResidentProfile,
  type ResidentRunSummary,
} from "../src/shared/residents.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import { mkSession, mkTask, mkTaskSummary } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The voice name registry (contract C): who can be addressed, computed from the daemon's own
// catalogs and kept current by their frames. A resident is listed while its profile is live and
// reads running while it has an open run; a task with a call sign reads running while a live
// session runs it, hibernated while hibernated, and otherwise not running - for 24 hours, or until
// another agent takes its name. The last tests run it against the real Registry, to pin the
// frames a window receives.

const home = tempDir("mission-voice-registry-");
process.env.HARNESS_HOME = home;

const { VoiceNameRegistry, VOICE_NAME_RETENTION_MS, computeVoiceRoster, wireVoiceNameEvents } = await import("../src/server/voice/names.ts");
const { VoiceStateStore } = await import("../src/server/voice/state.ts");
const { Registry } = await import("../src/server/registry.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { VOICE_CONFIG_DEFAULTS } = await import("../src/shared/voice.ts");
const { closeDb, loadFinishedTasksWithCallSign, taskNameRetirement, upsertTask, deleteTask, getTask: getStoredTask } = await import("../src/server/db.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const HOUR = 60 * 60 * 1000;

test("legacy Inbox names stay out of the roster and a resident falls back to its profile name", () => {
  const { names } = harness({ seed(sources) {
    sources.profiles.set("reference", profile("reference", { name: "Release Captain", referenceName: "INBOX" }));
    sources.profiles.set("profile", profile("profile", { name: "Inbox" }));
    sources.tasks.set("call-sign", callSignTask("call-sign", "iNbOx"));
  } });
  assert.deepEqual(names.roster().map(entry => [entry.name, entry.isReferenceName]), [["Release Captain", undefined]]);
  names.stop();
});

test("a resident with the profile name Inbox appears under its valid reference name", () => {
  const { names } = harness({ seed(sources) {
    sources.profiles.set("profile", profile("profile", { name: "Inbox", referenceName: "Scout" }));
  } });
  assert.deepEqual(names.roster().map(({ key, name, isReferenceName }) => ({ key, name, isReferenceName })), [
    { key: "resident:profile", name: "Scout", isReferenceName: true },
  ]);
  names.stop();
});

function profile(id: string, identity: { name: string; description?: string; referenceName?: string }, colorId = "teal"): ResidentProfile {
  const settings = ResidentProfileRevisionSchema.parse({
    identity,
    persona: { personaId: "builtin:fleet-triage" },
    board: { colorId },
    execution: { agent: "codex" },
  });
  return { id, name: identity.name, revision: 1, archivedAt: null, createdAt: 1, updatedAt: 1, settings };
}

function run(profileId: string, taskId: string, createdAt = 1): ResidentRunSummary {
  return {
    id: `run-${taskId}`, profileId, profileRevision: 1, taskId, launchState: "launched", personaName: null,
    compaction: { betweenIterations: true, nativeBackstop: false },
    loopState: "waiting", iteration: 1, lastSeq: 1, nextWakeAt: null, consumedGeneration: null,
    pauseReason: null, wakeReason: null, runRequestedAt: null, executionSlot: "primary" as const, fallback: null,
    settings: profile(profileId, { name: "pinned" }).settings, createdAt,
  };
}

/** A task that was launched once and carries a call sign. */
function callSignTask(id: string, callSign: string, over: Partial<Task> = {}): Task {
  return mkTask({ id, title: `Task ${id}`, callSign, status: "running", dispatchedAt: 10, sessionId: `s-${id}`, ...over });
}

function liveSession(id: string, taskId: string, over: Partial<Session> = {}): Session {
  return mkSession({ id, state: "idle", task: mkTaskSummary({ id: taskId }), ...over });
}

/** The Registry's catalogs and frames, in memory: what the name registry reads. */
class Sources {
  readonly profiles = new Map<string, ResidentProfile>();
  readonly runs = new Map<string, ResidentRunSummary>();
  readonly tasks = new Map<string, Task>();
  readonly sessions = new Map<string, Session>();
  private readonly listeners = new Set<(event: ServerEvent) => void>();
  listResidentProfiles() { return [...this.profiles.values()]; }
  listResidentRuns() { return [...this.runs.values()]; }
  listTasks() { return [...this.tasks.values()]; }
  liveSessions() { return [...this.sessions.values()].filter((session) => session.state !== "exited"); }
  subscribe(fn: (event: ServerEvent) => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private emit(event: ServerEvent) { for (const listener of this.listeners) listener(event); }
  upsertProfile(p: ResidentProfile) { this.profiles.set(p.id, p); this.emit({ type: "resident_profile_upsert", profile: p }); }
  removeProfile(id: string) { this.profiles.delete(id); this.emit({ type: "resident_profile_remove", id }); }
  upsertRun(r: ResidentRunSummary) { this.runs.set(r.id, r); this.emit({ type: "resident_run_upsert", run: r }); }
  removeRun(id: string) { this.runs.delete(id); this.emit({ type: "resident_run_remove", id }); }
  upsertTask(t: Task) { this.tasks.set(t.id, t); this.emit({ type: "task_upsert", task: t }); }
  removeTask(id: string) { this.tasks.delete(id); this.emit({ type: "task_remove", id }); }
  upsertSession(s: Session) { this.sessions.set(s.id, s); this.emit({ type: "session_upsert", session: s }); }
  removeSession(id: string) { this.sessions.delete(id); this.emit({ type: "session_remove", id }); }
}

function harness(opts: {
  enabled?: boolean;
  stored?: (id: string) => boolean;
  seed?: (sources: Sources) => void;
  finished?: (since: number) => readonly Task[];
  startAt?: number;
} = {}) {
  const sources = new Sources();
  opts.seed?.(sources);
  const clock = { now: opts.startAt ?? 1_000_000 };
  const timers: { fn: () => void; ms: number }[] = [];
  const flag = { on: opts.enabled ?? true };
  const names = new VoiceNameRegistry(sources, {
    now: () => clock.now,
    enabled: () => flag.on,
    taskStored: opts.stored ?? (() => true),
    ...(opts.finished ? { finishedNamedTasks: opts.finished } : {}),
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: (handle) => { const at = timers.indexOf(handle as (typeof timers)[number]); if (at >= 0) timers.splice(at, 1); },
  });
  const changes: SpokenName[][] = [];
  names.onChange((roster) => changes.push([...roster]));
  names.start();
  return { sources, names, clock, timers, flag, changes };
}

const brief = (roster: readonly SpokenName[]) => roster.map((entry) => `${entry.key} ${entry.name} ${entry.state}`);

test("a Sidekick duplicate shares the built-in reference name and routing follows their open runs", async (t) => {
  const { BUILTIN_RESIDENTS } = await import("../src/server/residents/builtin-residents.ts");
  const { VoiceRouter } = await import("../src/server/voice/router.ts");
  const { VoiceUtteranceSchema } = await import("../src/shared/voice-routing.ts");
  const builtin = BUILTIN_RESIDENTS.find(profile => profile.id === "builtin:sidekick")!;
  const identity = builtin.settings.identity;
  const copy = profile("copy", { ...identity, name: "Sidekick copy" });
  const profiles: ResidentProfile[] = [{ ...profile(builtin.id, identity), builtin: true }, copy];

  for (const running of [[copy.id], [builtin.id], [builtin.id, copy.id], []]) {
    const { roster } = computeVoiceRoster({ profiles, runs: running.map(id => run(id, id)), tasks: [],
      liveSessions: running.map(id => liveSession("session-" + id, id)), now: 3, stoppedAt: () => 0 });
    const delivered: string[] = [];
    const ask = t.mock.fn(async () => assert.fail("A shared spoken name must not reach a model"));
    const router = new VoiceRouter(() => ({ mode: "listening", roster, backend: "fluidaudio" }),
      () => ({ enabled: true, seconds: 4 }), { deliver: async target => { delivered.push(target.key); return "sent"; } },
      () => {}, { ask });
    t.after(() => router.reset());
    const id = "sidekick";
    await router.accept(VoiceUtteranceSchema.parse({ id, text: "Sidekick, if you get this, do nothing.", capturedAt: Date.now(), backend: "fluidaudio" }));
    await router.resolution(id);
    const card = router.activeCards()[0]!;
    assert.deepEqual(delivered, []);
    if (running.length === 1) {
      const key = "resident:" + running[0];
      assert.equal(card.state, "pending");
      assert.equal(card.parts[0]?.target?.key, key);
      assert.ok(await router.sendNow(id));
      assert.deepEqual(delivered, [key]);
    } else {
      assert.equal(card.state, "unsure");
      assert.equal(card.reason, "ambiguous-name");
      assert.deepEqual(card.candidates.map(row => row.id).sort(), profiles.map(p => "resident:" + p.id).sort());
      if (!running.length) {
        assert.ok(await router.pick(id, "resident:" + copy.id));
        assert.ok(await router.sendNow(id));
        assert.equal(router.heard.list()[0]?.outcome, "not-running");
        assert.match(router.heard.list()[0]!.detail, /isn't running\. Nothing was sent\. Relaunch the resident\./);
      }
    }
    assert.equal(ask.mock.callCount(), 0);
  }
});

test("a resident is listed by its reference name, else its profile name, and reads running while it has an open run", () => {
  const { sources, names, changes } = harness();
  sources.upsertProfile(profile("p-steve", { name: "Release Captain", description: "Cuts\n  the release", referenceName: "Steve" }));
  sources.upsertProfile(profile("p-carol", { name: "Carol" }, "violet"));
  assert.deepEqual(brief(names.roster()), ["resident:p-carol Carol not-running", "resident:p-steve Steve not-running"]);
  const steve = names.roster().find((entry) => entry.key === "resident:p-steve")!;
  assert.deepEqual(
    { kind: steve.kind, role: steve.role, colorId: steve.colorId, agent: steve.agent, taskId: steve.taskId, sessionId: steve.sessionId },
    { kind: "resident", role: "Cuts the release", colorId: "teal", agent: "codex", taskId: null, sessionId: null },
  );

  // Launch: an open run makes it running, and its session is named once one runs the run's task.
  sources.upsertRun(run("p-steve", "t-steve"));
  let entry = names.roster().find((e) => e.key === "resident:p-steve")!;
  assert.deepEqual([entry.state, entry.taskId, entry.sessionId], ["running", "t-steve", null]);
  sources.upsertSession(liveSession("s-steve", "t-steve"));
  entry = names.roster().find((e) => e.key === "resident:p-steve")!;
  assert.equal(entry.sessionId, "s-steve");

  // Stop: the run leaves the collection, and the resident stays on the roster, not running.
  sources.removeRun("run-t-steve");
  entry = names.roster().find((e) => e.key === "resident:p-steve")!;
  assert.deepEqual([entry.state, entry.taskId], ["not-running", null]);

  // Archived: the profile leaves the live catalog, and the roster with it.
  sources.removeProfile("p-steve");
  assert.deepEqual(brief(names.roster()), ["resident:p-carol Carol not-running"]);
  assert.ok(changes.length >= 5, "every change reached the listeners");
});

test("a call sign set by update lists the task, and taking it off removes it", () => {
  const { sources, names, changes } = harness();
  const task = callSignTask("t-1", "Alice", { callSign: null });
  sources.upsertTask(task);
  sources.upsertSession(liveSession("s-t-1", "t-1"));
  assert.deepEqual(names.roster(), []);
  sources.upsertTask({ ...task, callSign: "Alice" });
  assert.deepEqual(names.roster(), [{
    key: "task:t-1", name: "Alice", kind: "session", taskId: "t-1", sessionId: "s-t-1",
    role: "Task t-1", colorId: null, agent: "claude", state: "running",
  }]);
  sources.upsertTask({ ...task, callSign: "Alyce" });
  assert.deepEqual(brief(names.roster()), ["task:t-1 Alyce running"]);
  sources.upsertTask({ ...task, callSign: null });
  assert.deepEqual(names.roster(), []);
  assert.deepEqual(changes.map(brief), [["task:t-1 Alice running"], ["task:t-1 Alyce running"], []]);
});

test("a task in the backlog, or one that never launched, answers to nothing yet", () => {
  const { sources, names } = harness();
  sources.upsertTask(callSignTask("t-b", "Bea", { status: "backlog", dispatchedAt: null, sessionId: null }));
  sources.upsertTask(callSignTask("t-c", "Cy", { status: "cancelled", dispatchedAt: null, sessionId: null }));
  sources.upsertTask(callSignTask("t-r", "Rex", { kind: "resident" }));
  assert.deepEqual(names.roster(), []);
});

test("a task waiting for its first launch answers to nothing, and its day starts no earlier than the launch", () => {
  const { sources, names, clock, timers } = harness();
  const waiting = callSignTask("t-w", "Wren", { status: "dispatching", dispatchedAt: null, sessionId: null });
  sources.upsertTask(waiting);
  assert.deepEqual(names.roster(), [], "created to launch now, but the dispatcher has not reached it");
  assert.equal(timers.length, 0, "no 24 hours are counting for it");
  clock.now += 30 * HOUR;
  sources.upsertTask({ ...waiting, dispatchedAt: clock.now });
  assert.deepEqual(names.roster(), [], "a pending launch has no agent to answer");
  assert.equal(timers.length, 0);
  sources.upsertTask({ ...waiting, status: "running", dispatchedAt: clock.now, sessionId: "s-t-w" });
  sources.upsertSession(liveSession("s-t-w", "t-w"));
  assert.deepEqual(brief(names.roster()), ["task:t-w Wren running"]);
});

test("a pending launch cancelled before its first session cannot retire another task's name", () => {
  const { sources, names, clock } = harness();
  sources.upsertTask(callSignTask("old", "Alice", { status: "done", completedAt: clock.now - HOUR }));
  const attempt = callSignTask("new", "Alice", { status: "dispatching", sessionId: null });
  sources.upsertTask(attempt);
  sources.upsertTask({ ...attempt, status: "cancelled", completedAt: clock.now });
  assert.deepEqual(brief(names.roster()), ["task:old Alice not-running"]);
});

test("naming a previously unnamed session after its retention period leaves the roster empty", () => {
  const { sources, names, clock } = harness();
  const task = callSignTask("late", "Alice", { callSign: null });
  sources.upsertTask(task);
  sources.upsertSession(liveSession("s-late", "late"));
  sources.upsertSession(liveSession("s-late", "late", { state: "exited" }));
  clock.now += 25 * HOUR;
  sources.upsertTask({ ...task, callSign: "Alice" });
  assert.deepEqual(names.roster(), []);
});

test("a session that exits leaves its task not running, and the name leaves 24 hours after", () => {
  const { sources, names, clock, timers } = harness();
  sources.upsertTask(callSignTask("t-1", "Alice"));
  sources.upsertSession(liveSession("s-t-1", "t-1"));
  assert.deepEqual(brief(names.roster()), ["task:t-1 Alice running"]);

  sources.upsertSession(liveSession("s-t-1", "t-1", { state: "exited" }));
  const stoppedAt = clock.now;
  const entry = names.roster()[0]!;
  assert.deepEqual([entry.state, entry.sessionId], ["not-running", "s-t-1"], "the last session is kept for a follow-up");
  assert.equal(timers.length, 1, "a timer is set for the name's expiry");
  assert.equal(timers[0]!.ms, VOICE_NAME_RETENTION_MS);

  clock.now = stoppedAt + VOICE_NAME_RETENTION_MS - 1;
  sources.upsertSession(mkSession({ id: "other", state: "idle", task: null }));
  assert.deepEqual(brief(names.roster()), ["task:t-1 Alice not-running"], "still listed a moment before its day is up");
  clock.now = stoppedAt + VOICE_NAME_RETENTION_MS;
  timers.at(-1)!.fn();
  assert.deepEqual(names.roster(), [], "the timer removes it once 24 hours have passed");
});

test("a finished task counts its 24 hours from when it completed", () => {
  const { sources, names, clock } = harness();
  sources.upsertTask(callSignTask("t-done", "Otto", { status: "done", completedAt: clock.now - 23 * HOUR, sessionId: null }));
  assert.deepEqual(brief(names.roster()), ["task:t-done Otto not-running"]);
  sources.upsertTask(callSignTask("t-old", "Ada", { status: "failed", completedAt: clock.now - 25 * HOUR, sessionId: null }));
  assert.deepEqual(brief(names.roster()), ["task:t-done Otto not-running"], "a day past completion is gone");
});

test("a restart keeps a finished task's 24 hours but starts a still-open stopped task's clock again", () => {
  const { sources, names, clock } = harness();
  const stoppedAt = clock.now;
  sources.upsertTask(callSignTask("t-open", "Otto", { status: "running", sessionId: null }));
  sources.upsertTask(callSignTask("t-done", "Ada", { status: "done", completedAt: stoppedAt, sessionId: null }));
  assert.deepEqual(brief(names.roster()), ["task:t-done Ada not-running", "task:t-open Otto not-running"]);
  names.stop();

  // The daemon restarts 20 hours later: a new registry over the same rows, with no memory.
  clock.now = stoppedAt + 20 * HOUR;
  const restarted = new VoiceNameRegistry(sources, { now: () => clock.now, enabled: () => true, taskStored: () => true, setTimer: () => null, clearTimer: () => {} });
  restarted.start();
  assert.deepEqual(brief(restarted.roster()), ["task:t-done Ada not-running", "task:t-open Otto not-running"]);

  // 30 hours after both stopped: the finished task's stored completion time has run out, while the
  // open task's 24 hours count from the restart, so it is still listed.
  clock.now = stoppedAt + 30 * HOUR;
  restarted.refresh();
  assert.deepEqual(brief(restarted.roster()), ["task:t-open Otto not-running"]);
  clock.now = stoppedAt + 44 * HOUR;
  restarted.refresh();
  assert.deepEqual(brief(restarted.roster()), [], "24 hours after the restart it leaves too");
  restarted.stop();
});

test("a hibernated task reads hibernated, never expires, and reads running again when resumed", () => {
  const { sources, names, clock } = harness();
  sources.upsertTask(callSignTask("t-h", "Hazel", { status: "hibernated" }));
  assert.deepEqual(brief(names.roster()), ["task:t-h Hazel hibernated"]);
  clock.now += 30 * 24 * HOUR;
  sources.upsertTask(callSignTask("t-h", "Hazel", { status: "hibernated", updatedAt: 2 }));
  assert.deepEqual(brief(names.roster()), ["task:t-h Hazel hibernated"]);
  sources.upsertTask(callSignTask("t-h", "Hazel", { status: "running" }));
  sources.upsertSession(liveSession("s-h", "t-h"));
  assert.deepEqual(brief(names.roster()), ["task:t-h Hazel running"]);
});

test("a stopped task's name leaves at once when another agent takes it", () => {
  const { sources, names, clock } = harness();
  sources.upsertTask(callSignTask("t-old", "Alice", { status: "done", completedAt: clock.now - HOUR, sessionId: null }));
  assert.deepEqual(brief(names.roster()), ["task:t-old Alice not-running"]);

  // A running task with the same name, spelled differently, takes it.
  sources.upsertTask(callSignTask("t-new", "alice"));
  sources.upsertSession(liveSession("s-t-new", "t-new"));
  assert.deepEqual(brief(names.roster()), ["task:t-new alice running"]);

  // A resident that answers to the name takes it from a stopped task too.
  sources.upsertTask(callSignTask("t-sage", "Sage", { status: "done", completedAt: clock.now - HOUR, sessionId: null }));
  assert.ok(brief(names.roster()).includes("task:t-sage Sage not-running"));
  sources.upsertProfile(profile("p-r", { name: "Release Captain", referenceName: "Sage" }));
  assert.deepEqual(brief(names.roster()), ["resident:p-r Sage not-running", "task:t-new alice running"]);

  // Of two stopped tasks, the one that stopped later keeps the name.
  sources.upsertTask(callSignTask("t-x1", "Max", { status: "done", completedAt: clock.now - 3 * HOUR, sessionId: null }));
  sources.upsertTask(callSignTask("t-x2", "Max", { status: "done", completedAt: clock.now - 2 * HOUR, sessionId: null }));
  assert.ok(brief(names.roster()).includes("task:t-x2 Max not-running"));
  assert.ok(!brief(names.roster()).includes("task:t-x1 Max not-running"));
});

test("a resident taking a canonically equivalent spelling retires the stopped task", () => {
  const { sources, names, clock } = harness();
  sources.upsertTask(callSignTask("old", "José", { status: "done", completedAt: clock.now }));
  const spelling = "Jose\u0301";
  sources.upsertProfile(profile("resident", { name: spelling }));
  assert.deepEqual(names.roster().map((entry) => entry.name), [spelling]);
  sources.removeProfile("resident");
  assert.deepEqual(names.roster(), []);
});

test("a resident releasing a reused name never restores the stopped task, cached or evicted", () => {
  for (const evict of [false, true]) {
    const { sources, names, clock } = harness();
    const task = callSignTask("retired", "Quill", { status: "done", completedAt: clock.now });
    sources.upsertTask(task);
    if (evict) sources.removeTask(task.id);
    sources.upsertProfile(profile("captain", { name: "Quill" }));
    sources.removeProfile("captain");
    assert.deepEqual(names.roster(), [], evict ? "evicted" : "cached");
    sources.upsertTask({ ...task, status: "hibernated" });
    assert.deepEqual(brief(names.roster()), ["task:retired Quill hibernated"]);
  }
});

test("retirement survives a restart and clears when the task next runs", () => {
  const sources = new Sources();
  const now = Date.now();
  const task = callSignTask("retirement-restart", "Rook", { status: "done", completedAt: now });
  upsertTask(task);
  const deps = {
    now: () => now, enabled: () => true, taskStored: () => true,
    finishedNamedTasks: loadFinishedTasksWithCallSign, retirement: taskNameRetirement,
  };
  const before = new VoiceNameRegistry(sources, deps);
  before.start();
  sources.upsertProfile(profile("captain", { name: "Rook" }));
  sources.removeProfile("captain");
  before.stop();
  const after = new VoiceNameRegistry(sources, deps);
  after.start();
  try {
    assert.ok(!after.roster().some((entry) => entry.taskId === task.id));
    assert.equal(getStoredTask(task.id)?.callSign, "Rook");
    sources.upsertTask({ ...task, status: "running" });
    sources.upsertSession(liveSession("again", task.id));
    sources.removeSession("again");
    assert.ok(after.roster().some((entry) => entry.taskId === task.id));
    assert.equal(taskNameRetirement.read(task.id), null);
  } finally {
    after.stop();
    deleteTask(task.id);
  }
});

test("a task the Registry evicts from memory keeps its name for its day, and a deleted one leaves at once", () => {
  const stored = new Set(["t-evicted"]);
  const { sources, names, clock } = harness({ stored: (id) => stored.has(id) });
  sources.upsertTask(callSignTask("t-evicted", "Otto", { status: "done", completedAt: clock.now - HOUR, sessionId: null }));
  sources.upsertTask(callSignTask("t-deleted", "Ada", { status: "done", completedAt: clock.now - HOUR, sessionId: null }));
  sources.removeTask("t-evicted");
  sources.removeTask("t-deleted");
  assert.deepEqual(brief(names.roster()), ["task:t-evicted Otto not-running"]);
  clock.now += 24 * HOUR;
  sources.upsertSession(mkSession({ id: "nudge", state: "idle", task: null }));
  assert.deepEqual(names.roster(), [], "the evicted task's day ends like any other");
});

test("with the flag off the roster is kept current but nothing is published", () => {
  const { sources, names, changes, flag, timers } = harness({ enabled: false });
  sources.upsertTask(callSignTask("t-1", "Alice", { status: "done", completedAt: 999_000, sessionId: null }));
  assert.deepEqual(changes, [], "nothing is published while voice is off");
  assert.deepEqual(brief(names.roster()), ["task:t-1 Alice not-running"], "the roster still answers");
  assert.equal(timers.length, 1, "the expiry timer is armed whatever the flag");
  flag.on = true;
  sources.upsertTask(callSignTask("t-2", "Bea"));
  sources.upsertSession(liveSession("s-t-2", "t-2"));
  assert.deepEqual(changes.map(brief).at(-1), ["task:t-1 Alice not-running", "task:t-2 Bea running"]);
});

test("a task that stops while voice is off counts its 24 hours from when it stopped, not from when voice comes back", () => {
  const { sources, names, clock, timers, flag } = harness({ enabled: false });
  sources.upsertTask(callSignTask("t-1", "Otto"));
  sources.upsertSession(liveSession("s-t-1", "t-1"));
  const stoppedAt = clock.now;
  sources.upsertSession(liveSession("s-t-1", "t-1", { state: "exited" }));

  // Voice comes back on ten hours later: the name is listed, and its day began when it stopped.
  clock.now = stoppedAt + 10 * HOUR;
  flag.on = true;
  assert.deepEqual(brief(names.roster()), ["task:t-1 Otto not-running"]);
  clock.now = stoppedAt + VOICE_NAME_RETENTION_MS;
  timers.at(-1)!.fn();
  assert.deepEqual(names.roster(), [], "it leaves 24 hours after it stopped");
});

test("a restart keeps a finished task's name the Registry did not reload, for the rest of its day", () => {
  const now = 100 * HOUR;
  const finished = (id: string, callSign: string, stoppedHoursAgo: number) => callSignTask(id, callSign, {
    status: "done", sessionId: null, completedAt: now - stoppedHoursAgo * HOUR, updatedAt: now - stoppedHoursAgo * HOUR,
  });
  let asked: number | null = null;
  const { names, timers } = harness({
    startAt: now,
    seed: (sources) => sources.tasks.set("t-loaded", finished("t-loaded", "Lee", 1)),
    finished: (since) => {
      asked = since;
      return [finished("t-kept", "Kit", 2), finished("t-gone", "Gus", 25), finished("t-loaded", "Lee", 1)];
    },
  });
  assert.equal(asked, now - VOICE_NAME_RETENTION_MS, "asked at start for one day back");
  assert.deepEqual(brief(names.roster()), ["task:t-kept Kit not-running", "task:t-loaded Lee not-running"],
    "not reloaded but inside its day: kept; past its day: not; reloaded: listed once");
  assert.equal(timers.at(-1)!.ms, 22 * HOUR, "Kit's name expires 24 hours after its task stopped");
});

test("a listed task the Registry evicts while voice is off keeps its name for its day", () => {
  const { sources, names, clock, flag } = harness({ enabled: false, stored: () => true });
  sources.upsertTask(callSignTask("t-done", "Otto", { status: "done", completedAt: clock.now - HOUR, sessionId: null }));
  sources.removeTask("t-done");
  flag.on = true;
  assert.deepEqual(brief(names.roster()), ["task:t-done Otto not-running"], "kept, not dropped early");
  clock.now += 23 * HOUR;
  sources.upsertSession(mkSession({ id: "nudge", state: "idle", task: null }));
  assert.deepEqual(names.roster(), [], "and gone once its day is up");
});

test("a session frame that changes neither its liveness nor its task does not recompute", () => {
  const { sources, names, changes } = harness();
  sources.upsertTask(callSignTask("t-1", "Alice"));
  sources.upsertSession(liveSession("s-t-1", "t-1"));
  const before = changes.length;
  let reads = 0;
  const list = sources.listTasks.bind(sources);
  sources.listTasks = () => { reads++; return list(); };
  sources.upsertSession(liveSession("s-t-1", "t-1", { state: "working" }));
  sources.upsertSession(liveSession("s-t-1", "t-1", { state: "idle" }));
  assert.equal(reads, 0);
  assert.equal(changes.length, before);
  assert.equal(names.roster().length, 1);
});

test("only a practice agent is listed under a practice call sign: never ordinary work or a resident, in any state", async () => {
  const { TOUR_DEMO_LABEL } = await import("../src/shared/protocol.ts");
  const { VOICE_PRACTICE_LABEL, VOICE_PRACTICE_TITLES, voicePracticeIntent } = await import("../src/shared/voice-practice.ts");
  const roster = (tasks: Task[], live: Session[] = [], profiles: ResidentProfile[] = []) => computeVoiceRoster({
    profiles, runs: [], tasks, liveSessions: live, stoppedAt: (task) => task.completedAt ?? 0, now: HOUR,
  }).roster.map((entry) => `${entry.name} ${entry.state}`);
  // Ordinary work holding one from before the names were reserved, whatever its state.
  assert.deepEqual(roster([
    callSignTask("t-running", "Echo"),
    callSignTask("t-hibernated", "nova", { status: "hibernated", sessionId: null }),
    callSignTask("t-stopped", "Echo", { sessionId: "s-gone" }),
    callSignTask("t-done", "Nova", { status: "done", completedAt: HOUR - 1, sessionId: null }),
    callSignTask("t-otto", "Otto", { status: "done", completedAt: HOUR - 1, sessionId: null }),
  ], [liveSession("s-running", "t-running")]), ["Otto not-running"], "an unreserved name keeps its usual rules");
  // The practice agent is listed under its name, running or stopped for the resend step.
  const practice = (id: string, role: "agent" | "absent", name: string, over: Partial<Task> = {}) => callSignTask(id, name, {
    title: VOICE_PRACTICE_TITLES[role], intent: voicePracticeIntent(role, name), labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], kind: "chat", ...over,
  });
  assert.deepEqual(roster([practice("p-echo", "agent", "Echo"), practice("p-nova", "absent", "Nova", { status: "failed", sessionId: "s-old" }),
    callSignTask("t-stopped", "Echo", { sessionId: "s-gone" })], [liveSession("s-echo", "p-echo")]), ["Echo running", "Nova not-running"]);
  // A resident's reserved reference name gives way to its profile name; one named only by a
  // reserved name is not listed.
  assert.deepEqual(roster([], [], [
    profile("p-ref", { name: "Release Captain", referenceName: "Echo" }),
    profile("p-name", { name: "Nova" }),
    profile("p-ok", { name: "Watcher", referenceName: "Scout" }),
  ]), ["Release Captain not-running", "Scout not-running"]);
});

test("residents come first, then sessions, each by name", () => {
  const result = computeVoiceRoster({
    profiles: [profile("p-z", { name: "Zed" }), profile("p-a", { name: "amber" })],
    runs: [run("p-z", "t-old", 1), run("p-z", "t-new", 2)],
    tasks: [callSignTask("t-2", "bravo"), callSignTask("t-1", "Alpha")],
    liveSessions: [liveSession("s-1", "t-1"), liveSession("s-2", "t-2"), liveSession("s-z", "t-new")],
    stoppedAt: () => 0,
    now: 0,
  });
  assert.deepEqual(result.roster.map((entry) => entry.name), ["amber", "Zed", "Alpha", "bravo"]);
  assert.equal(result.roster[1]!.taskId, "t-new", "the newest open run is the one that answers");
  assert.equal(result.roster[1]!.sessionId, "s-z");
  assert.equal(result.nextExpiry, null, "nothing stopped, nothing expires");
});

// ---- against the real Registry ----

test("a restarted daemon reads back a named finished task past the Registry's 50 most recent", () => {
  const now = Date.now();
  const before = new Registry();
  before.upsertTask(mkTask({
    id: "t-restart-quill", title: "Old named", callSign: "Quill", status: "done", sessionId: null,
    dispatchedAt: now - 3 * HOUR, completedAt: now - 2 * HOUR, updatedAt: now - 2 * HOUR,
  }));
  before.upsertTask(mkTask({
    id: "t-restart-old", title: "Named yesterday", callSign: "Opal", status: "done", sessionId: null,
    dispatchedAt: now - 30 * HOUR, completedAt: now - 25 * HOUR, updatedAt: now - 25 * HOUR,
  }));
  for (let i = 0; i < 50; i++) {
    before.upsertTask(mkTask({ id: `t-restart-newer-${i}`, status: "done", sessionId: null, completedAt: now - HOUR, updatedAt: now - HOUR + i }));
  }

  const restarted = new Registry();
  assert.equal(restarted.getTask("t-restart-quill"), undefined, "a restart reloads only the 50 most recent finished tasks");
  assert.deepEqual(loadFinishedTasksWithCallSign(now - VOICE_NAME_RETENTION_MS).map((task) => task.id), ["t-restart-quill"],
    "the query reads named finished tasks inside the day, and only those");
  const names = new VoiceNameRegistry(restarted, {
    // Wired as the daemon wires it (src/server/index.ts).
    now: () => now, enabled: () => false, taskStored: (id) => getStoredTask(id) !== undefined,
    finishedNamedTasks: loadFinishedTasksWithCallSign,
    setTimer: () => null, clearTimer: () => {},
  });
  names.start();
  try {
    assert.deepEqual(brief(names.roster()).filter((entry) => entry.includes("t-restart-")), ["task:t-restart-quill Quill not-running"]);

    // Deleted while out of the Registry's memory: its removal is still published, so it leaves at once.
    const removed: string[] = [];
    restarted.subscribe((event) => { if (event.type === "task_remove") removed.push(event.id); });
    restarted.removeTask("t-restart-quill");
    assert.deepEqual(removed, ["t-restart-quill"]);
    assert.deepEqual(brief(names.roster()).filter((entry) => entry.includes("t-restart-")), []);
    restarted.removeTask("t-never-stored");
    assert.deepEqual(removed, ["t-restart-quill"], "an id that was never stored publishes nothing");
  } finally {
    names.stop();
  }
});

test("the Registry carries a call sign on the session's task and publishes the roster as voice_roster", () => {
  flags.applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  try {
    const registry = new Registry();
    const events: ServerEvent[] = [];
    registry.subscribe((event) => events.push(event));
    const store = new VoiceStateStore({ now: () => Date.now(), enabled: flags.featureEnabled, config: () => VOICE_CONFIG_DEFAULTS });
    const names = new VoiceNameRegistry(registry, { now: () => Date.now(), enabled: () => flags.featureEnabled("voice"), taskStored: () => true });
    const stop = wireVoiceNameEvents(names, (roster) => registry.emitVoiceRoster(roster), store);
    try {
      registry.upsertTask(mkTask({ id: "t-alice", title: "Fix the parser", callSign: "Alice", status: "running", dispatchedAt: 5, sessionId: "sdk:alice" }));
      const session = registry.registerSdkSession({
        id: "sdk:alice", agent: "claude", name: "parser", cwd: home, repoRoot: home, agentSessionId: "agent:alice",
      });
      assert.equal(session.task?.callSign, "Alice", "the session's task summary carries the call sign");
      const rosters = events.flatMap((event) => (event.type === "voice_roster" ? [event.roster] : []));
      assert.deepEqual(rosters.map(brief), [["task:t-alice Alice not-running"], ["task:t-alice Alice running"]]);
      assert.equal(rosters.at(-1)![0]!.sessionId, "sdk:alice");
      assert.deepEqual(brief(store.state().roster), ["task:t-alice Alice running"], "the voice state reads the same roster");

      // A frame that restates the roster is dropped.
      const count = events.length;
      registry.emitVoiceRoster(names.roster());
      assert.equal(events.length, count);

      // A task without a call sign moves nothing.
      registry.upsertTask(mkTask({ id: "t-plain", status: "running", dispatchedAt: 5 }));
      assert.equal(events.filter((event) => event.type === "voice_roster").length, 2);
    } finally {
      stop();
    }
  } finally {
    flags.applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
  }
});

test("with the voice flag off the Registry sends no voice_roster frame", () => {
  const registry = new Registry();
  const events: ServerEvent[] = [];
  registry.subscribe((event) => events.push(event));
  registry.emitVoiceRoster([]);
  assert.deepEqual(events.filter((event) => event.type === "voice_roster"), []);
  assert.equal(registry.snapshot().voice, undefined, "the snapshot has no voice state either");
});
