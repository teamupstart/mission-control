import assert from "node:assert/strict";
import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Copilot's learner record and memory (Phase 4 of `docs/plans/copilot/`, C8): the schema, the
// atomic writer, a malformed file read as `repair` with one warning and never overwritten, and
// `CopilotMemory` raising, landing, rewriting and forgetting on a fake clock and a fake registry.

const home = realpathSync(tempDir("mission-copilot-learner-"));
process.env.MISSION_HOME = home;

const { ensureNativeStateLockAddon } = await import("./helpers/native-state-lock.ts");
ensureNativeStateLockAddon();
const learnerModule = await import("../src/server/copilot/learner.ts");
const { COPILOT_LEARNER_MAX_BYTES, copilotLearnerPath, emptyCopilotLearner, readCopilotLearner, updateCopilotLearner, withFeatureUse, writeCopilotLearner } = learnerModule;
const { CopilotMemory } = await import("../src/server/copilot/memory.ts");
const { COPILOT_PREFERENCES_MAX, CopilotLearnerSchema, copilotSettings } = await import("../src/shared/copilot.ts");
const { removeResidentState, residentStateDir } = await import("../src/server/residents/state.ts");
const db = await import("../src/server/db.ts");
const { mkTask } = await import("./helpers/session-fixture.ts");
type Task = import("../src/shared/types.ts").Task;
type ServerEvent = import("../src/shared/types.ts").ServerEvent;
type CopilotPendingTip = import("../src/shared/copilot.ts").CopilotPendingTip;
type CopilotSettingsOverride = import("../src/shared/copilot.ts").CopilotSettingsOverride;

const PROFILE = "builtin:copilot";
const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
const HOUR = 3_600_000;

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

async function clear(): Promise<void> {
  await removeResidentState(PROFILE, residentStateDir(PROFILE)).catch(() => undefined);
}
beforeEach(clear);

/** A fake registry with the slice `CopilotMemory` reads, and a hand-cranked clock and timers. */
function harness(options: { tasks?: Task[]; override?: CopilotSettingsOverride; loopEnabled?: boolean; level?: number | null } = {}) {
  const listeners = new Set<(event: ServerEvent) => void>();
  const tasks = new Map((options.tasks ?? []).map((task) => [task.id, task]));
  const tips: Array<CopilotPendingTip | null> = [];
  const flags = new Map<string, boolean>();
  let now = T0;
  const settings = { override: options.override, loopEnabled: options.loopEnabled ?? true, level: options.level ?? null };
  const memory = new CopilotMemory({
    registry: {
      subscribe: (fn: (event: ServerEvent) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      listTasks: () => [...tasks.values()],
      listResidentRuns: () => [],
      pendingReviews: () => [],
      emitCopilotTip: (tip: CopilotPendingTip | null) => { tips.push(tip); },
    } as never,
    enabled: () => true,
    read: () => ({ settings: copilotSettings(settings.override), loopEnabled: settings.loopEnabled, achievementsLevel: settings.level }),
    flagEnabled: (id) => flags.get(id) ?? false,
    voicePrerequisitesMet: () => false,
    now: () => now,
    // Timers never fire on their own: the test calls `evaluate()` when it wants a decision.
    setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
    clearTimer: () => undefined,
  });
  return {
    memory,
    tips,
    settings,
    advance(ms: number) { now += ms; },
    now: () => now,
    upsert(task: Task) {
      tasks.set(task.id, task);
      for (const fn of listeners) fn({ type: "task_upsert", task } as ServerEvent);
    },
  };
}

test("the writer validates, writes atomically with no temporary left behind, and the reader round-trips", () => {
  const learner = { ...emptyCopilotLearner(T0), preferences: { "answer-length": "short" }, futureField: { kept: true } };
  writeCopilotLearner(learner);
  const read = readCopilotLearner(T0);
  assert.equal(read.status, "ok");
  assert.equal(read.exists, true);
  assert.deepEqual(read.learner.preferences, { "answer-length": "short" });
  assert.deepEqual((read.learner as Record<string, unknown>).futureField, { kept: true }, "unknown fields survive a write");
  // Nested records keep a newer build's fields too.
  const nested = { ...emptyCopilotLearner(T0), featuresUsed: { "palette-opened": { firstAt: T0, lastAt: T0, count: 1, source: "window" } } };
  writeCopilotLearner(nested);
  assert.equal((readCopilotLearner(T0).learner.featuresUsed["palette-opened"] as Record<string, unknown>).source, "window");
  // A later use keeps it too.
  writeCopilotLearner(withFeatureUse(readCopilotLearner(T0).learner, "palette-opened", T0 + 1));
  const counted = readCopilotLearner(T0).learner.featuresUsed["palette-opened"] as Record<string, unknown>;
  assert.equal(counted.source, "window");
  assert.equal(counted.count, 2);
  writeCopilotLearner(learner);
  assert.deepEqual(readdirSync(dirname(copilotLearnerPath())).filter((name) => name.endsWith(".tmp")), []);
  assert.throws(() => writeCopilotLearner({ ...emptyCopilotLearner(T0), preferences: { "Bad Key": "x" } }), "an invalid record is never written");
  assert.deepEqual(readCopilotLearner(T0).learner.preferences, { "answer-length": "short" });
});

test("a missing record reads as empty; a malformed one reads as repair, warns once, and is never overwritten", (t) => {
  const missing = readCopilotLearner(T0);
  assert.equal(missing.status, "ok");
  assert.equal(missing.exists, false);

  writeCopilotLearner(emptyCopilotLearner(T0));
  writeFileSync(copilotLearnerPath(), "{ not json");
  const warnings: unknown[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  for (let i = 0; i < 3; i += 1) assert.equal(readCopilotLearner(T0).status, "repair");
  assert.equal(warnings.length, 1, "one warning for one malformed file");

  const update = updateCopilotLearner((learner) => ({ ...learner, preferences: { tone: "plain" } }), { now: T0 });
  assert.deepEqual(update, { ok: false, error: "repair" });
  assert.equal(readFileSync(copilotLearnerPath(), "utf8"), "{ not json", "the malformed file is left for Reset");

  writeFileSync(copilotLearnerPath(), JSON.stringify({ ...emptyCopilotLearner(T0), schemaVersion: 99 }));
  assert.equal(readCopilotLearner(T0).status, "repair", "a record that fails the schema is malformed too");
  assert.equal(warnings.length, 2, "a different malformed content warns again");
});

test("the schema keeps evidence short and lessons and tips bounded", () => {
  const lesson = { id: "dispatch", topic: "Dispatch", state: "taught", taughtAt: T0, updatedAt: T0, evidence: "x".repeat(121) };
  assert.equal(CopilotLearnerSchema.safeParse({ ...emptyCopilotLearner(T0), lessons: [lesson] }).success, false);
  assert.equal(CopilotLearnerSchema.safeParse({ ...emptyCopilotLearner(T0), lessons: [{ ...lesson, evidence: "asked twice" }] }).success, true);
});

test("a new record is seeded from the daemon's records, so an experienced person is not told how to dispatch", () => {
  const h = harness({ tasks: [mkTask({ id: "old", status: "done", createdAt: T0 - 40 * 86_400_000 }), mkTask({ id: "queued", status: "backlog", createdAt: T0 - 2 * 86_400_000 })] });
  h.memory.evaluate();
  const learner = readCopilotLearner(h.now()).learner;
  assert.equal(learner.featuresUsed["task-dispatched"]?.count, 1);
  assert.equal(learner.featuresUsed["task-queued"]?.count, 1);
  assert.notEqual(h.tips.at(-1)?.ruleId, "first-dispatch");
});

test("a dispatch queued before the first evaluation is counted once, by the seed; a dashboard use still counts", () => {
  const h = harness({ tasks: [mkTask({ id: "early", status: "running", createdAt: T0 - 60_000 })] });
  h.memory.noteUses(["task-dispatched", "palette-opened"], T0 - 60_000);
  h.memory.evaluate();
  const learner = readCopilotLearner(h.now()).learner;
  assert.equal(learner.featuresUsed["task-dispatched"]?.count, 1);
  assert.equal(learner.featuresUsed["palette-opened"]?.count, 1);
});

test("first-dispatch is raised and announced once, lands when a task is dispatched, and is never raised again", () => {
  const h = harness();
  h.memory.start();
  h.memory.evaluate();
  assert.equal(h.tips.length, 1);
  assert.equal(h.tips[0]?.ruleId, "first-dispatch");
  assert.equal(h.tips[0]?.question, "How do I dispatch my first task?");
  h.memory.evaluate();
  assert.equal(h.tips.length, 1, "an unchanged pending tip is not announced again");

  h.advance(HOUR);
  h.upsert(mkTask({ id: "t1", status: "backlog" }));
  h.upsert(mkTask({ id: "t1", status: "running" }));
  h.memory.evaluate();
  const learner = readCopilotLearner(h.now()).learner;
  assert.equal(learner.featuresUsed["task-queued"]?.count, 1);
  assert.equal(learner.featuresUsed["task-dispatched"]?.count, 1);
  assert.equal(learner.tips.find((tip) => tip.ruleId === "first-dispatch")?.state, "learned");
  assert.equal(h.tips.at(-1), null, "the landed tip leaves the console");
  h.memory.stop();
});

test("Don't suggest this dismisses the rule; later events never raise it again", () => {
  const h = harness();
  h.memory.evaluate();
  assert.deepEqual(h.memory.tipAction("first-dispatch", "dismiss"), { ok: true, message: "ok" });
  assert.equal(h.tips.at(-1), null);
  h.advance(30 * 86_400_000);
  h.memory.evaluate();
  const learner = readCopilotLearner(h.now()).learner;
  assert.equal(learner.tips.find((tip) => tip.ruleId === "first-dispatch")?.state, "dismissed");
  assert.notEqual(h.tips.at(-1)?.ruleId, "first-dispatch");
  assert.equal(h.memory.tipAction("no-such-rule", "show").ok, false);
});

test("recording a rule Mission Control never raised takes no place in the day's cap or spacing", () => {
  const h = harness();
  assert.equal(h.memory.record({ kind: "tip", ruleId: "palette", state: "learned" }).ok, true);
  const recorded = readCopilotLearner(h.now()).learner.tips.find((tip) => tip.ruleId === "palette")!;
  assert.equal(recorded.raisedAt, 0);
  assert.equal(recorded.state, "learned");
  // The next real tip is raised at once, not four hours later.
  h.memory.evaluate();
  assert.equal(h.tips.at(-1)?.ruleId, "first-dispatch");
});

test("turning on Quiet mode retires the waiting tip, so no card or dot stays", () => {
  const h = harness();
  h.memory.evaluate();
  assert.equal(h.tips.at(-1)?.ruleId, "first-dispatch");
  h.settings.override = { tips: { enabled: false } };
  h.memory.evaluate();
  assert.equal(h.tips.at(-1), null);
  assert.equal(readCopilotLearner(h.now()).learner.tips.find((tip) => tip.ruleId === "first-dispatch")?.state, "shown");
});

test("a reset drops the feature uses noticed before it", () => {
  const h = harness();
  h.memory.noteUses(["palette-opened"]);
  h.memory.cleared();
  h.memory.evaluate();
  assert.equal(readCopilotLearner(h.now()).learner.featuresUsed["palette-opened"], undefined);
});

test("preferences are capped, and the writer never keeps a record the reader would refuse", () => {
  const h = harness();
  for (let i = 0; i < COPILOT_PREFERENCES_MAX; i++) {
    assert.equal(h.memory.record({ kind: "preference", action: "set", key: `pref-${i}`, value: "v" }).ok, true);
  }
  const over = h.memory.record({ kind: "preference", action: "set", key: "one-more", value: "v" });
  assert.equal(over.ok, false);
  assert.equal(h.memory.record({ kind: "preference", action: "set", key: "pref-0", value: "changed" }).ok, true, "an existing key can still change");
  const huge = { ...emptyCopilotLearner(T0), lessons: Array.from({ length: 200 }, (_, i) => ({
    id: `l-${i}`, topic: "t".repeat(80), state: "taught" as const, taughtAt: T0, updatedAt: T0, evidence: "e".repeat(120), feature: null, offeredAgainAt: null,
  })), tips: [], featuresUsed: {}, preferences: {} };
  // 200 lessons fit; a record past the limit is refused before anything is written.
  writeCopilotLearner(huge);
  assert.throws(() => writeCopilotLearner({ ...huge, previewFlagsSeen: Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`flag-${i}`, T0])) }), /would exceed/);
  assert.equal(readCopilotLearner(T0).status, "ok");
});

test("a use in a failed write is kept and counted by the next evaluation", () => {
  const h = harness();
  h.memory.evaluate();
  // A record just under the size limit: one more use, or the tip, makes the write fail.
  const base = readCopilotLearner(h.now()).learner;
  const flags: Record<string, number> = { ...base.previewFlagsSeen };
  const size = () => Buffer.byteLength(`${JSON.stringify({ ...base, previewFlagsSeen: flags }, null, 2)}\n`);
  for (let i = 0; size() < COPILOT_LEARNER_MAX_BYTES - 20; i++) flags[`pad-${i}`] = 0;
  writeCopilotLearner({ ...base, previewFlagsSeen: flags });
  h.memory.noteUses(["palette-opened"], h.now());
  h.memory.evaluate();
  assert.equal(readCopilotLearner(h.now()).learner.featuresUsed["palette-opened"], undefined, "the write failed");
  writeCopilotLearner(base);
  h.memory.evaluate();
  assert.equal(readCopilotLearner(h.now()).learner.featuresUsed["palette-opened"]?.count, 1);
});

test("two uses in one batch: the one inside the landing window lands the lesson", () => {
  const h = harness();
  assert.equal(h.memory.record({ kind: "lesson", state: "taught", topic: "The palette", feature: "palette-opened" }).ok, true);
  const taughtAt = h.now();
  h.advance(16 * 86_400_000);
  h.memory.noteUses(["palette-opened"], taughtAt + 13 * 86_400_000);
  h.memory.noteUses(["palette-opened"], taughtAt + 15 * 86_400_000);
  h.memory.evaluate();
  assert.equal(readCopilotLearner(h.now()).learner.lessons.find((lesson) => lesson.topic === "The palette")?.state, "learned");
});

test("Quiet mode and the daily wake off raise nothing", () => {
  const quiet = harness({ override: { tips: { enabled: false } } });
  quiet.memory.evaluate();
  assert.deepEqual(quiet.tips, []);
  const asleep = harness({ loopEnabled: false });
  asleep.memory.evaluate();
  assert.deepEqual(asleep.tips, []);
  assert.equal(readCopilotLearner(T0).learner.tips.length, 0);
});

test("pendingTip rewrites only the pending tip's text, and never creates a tip", () => {
  const h = harness();
  const refused = h.memory.record({ kind: "pendingTip", ruleId: "first-dispatch", text: "Try dispatching the README fix." });
  assert.equal(refused.ok, false);
  assert.equal(readCopilotLearner(T0).learner.tips.length, 0, "no tip was created");

  h.memory.evaluate();
  const rewritten = h.memory.record({ kind: "pendingTip", ruleId: "first-dispatch", text: "Try dispatching the README fix." });
  assert.equal(rewritten.ok, true);
  const tip = readCopilotLearner(T0).learner.tips[0]!;
  assert.equal(tip.text, "Try dispatching the README fix.");
  assert.equal(tip.rewritten, true);
  assert.equal(tip.state, "pending");
  assert.equal(h.tips.at(-1)?.text, "Try dispatching the README fix.", "the rewrite is announced");
  assert.equal(h.memory.record({ kind: "pendingTip", ruleId: "palette", text: "Another rule" }).ok, false, "only the pending rule");
});

test("lessons: recorded, not taught again within 14 days, offered once more after, then refused", () => {
  const h = harness();
  assert.equal(h.memory.record({ kind: "lesson", state: "taught", topic: "The backlog", evidence: "asked how to queue", feature: "task-queued" }).ok, true);
  const again = h.memory.record({ kind: "lesson", state: "taught", topic: "The backlog" });
  assert.match(again.ok ? again.message : "", /taught recently/);
  h.advance(15 * 86_400_000);
  const offered = h.memory.record({ kind: "lesson", state: "taught", topic: "The backlog" });
  assert.match(offered.ok ? offered.message : "", /offered once more/);
  h.advance(15 * 86_400_000);
  const third = h.memory.record({ kind: "lesson", state: "taught", topic: "The backlog" });
  assert.equal(third.ok, false);
  assert.equal(h.memory.record({ kind: "lesson", state: "learned", topic: "The backlog" }).ok, true);
  const learned = h.memory.record({ kind: "lesson", state: "taught", topic: "The backlog" });
  assert.equal(learned.ok, false, "a learned lesson is not taught again");
  const lesson = readCopilotLearner(h.now()).learner.lessons[0]!;
  assert.equal(lesson.id, "the-backlog");
  assert.equal(lesson.evidence, "asked how to queue");
});

test("preferences and Forget: each row removes on its own; a missing row is 404", () => {
  const h = harness();
  assert.equal(h.memory.record({ kind: "preference", action: "set", key: "answer-length", value: "short" }).ok, true);
  assert.equal(h.memory.record({ kind: "lesson", state: "taught", topic: "Scouts" }).ok, true);
  h.memory.evaluate();
  assert.deepEqual(h.memory.forget("preference", "answer-length"), { ok: true, message: "Forgotten." });
  assert.deepEqual(h.memory.forget("lesson", "scouts"), { ok: true, message: "Forgotten." });
  assert.deepEqual(h.memory.forget("tip", "first-dispatch"), { ok: true, message: "Forgotten." });
  const learner = readCopilotLearner(h.now()).learner;
  assert.deepEqual(learner.preferences, {});
  assert.deepEqual(learner.lessons, []);
  assert.deepEqual(learner.tips, []);
  const missing = h.memory.forget("lesson", "scouts");
  assert.equal(missing.ok, false);
  assert.equal(missing.ok ? 0 : missing.status, 404);
});

test("the teaching level follows achievements and the pin, live", () => {
  const h = harness({ level: 3 });
  assert.equal(h.memory.teachingLevel(), "advanced");
  h.settings.override = { teachingLevel: "beginner" };
  assert.equal(h.memory.teachingLevel(), "beginner");
  assert.equal(h.memory.view().teachingLevel, "beginner");
  h.settings.level = null;
  h.settings.override = undefined;
  assert.equal(h.memory.view().teachingLevel, "beginner");
});
