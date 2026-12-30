import assert from "node:assert/strict";
import test from "node:test";
import { mergeStorageHealth } from "../src/web/useStorage.ts";
import { storageHealthFixture } from "./helpers/storage-fixtures.ts";

// What is at stake: Measure now starts a walk, and the page learns where it is from two sources,
// the stream and a route read, which can be delivered in either order. Shown as delivered, a
// stale answer can put the page back on "Measuring…" after the walk finished, or back on idle
// after a new walk began - and nothing further arrives to correct either.

/** A health whose measurement describes the walk that started at `startedAt`. */
const walk = (startedAt: number | null, measuring: boolean, measuredAt: number | null, error: string | null = null) => {
  const base = storageHealthFixture();
  return { ...base, usage: { ...base.usage, startedAt, measuring, measuredAt, error } };
};

test("a read taken mid-walk cannot put back a walk the stream already said finished", () => {
  const finished = walk(10, false, 20);
  const midWalk = walk(10, true, 5);
  const shown = mergeStorageHealth(finished, midWalk);
  assert.equal(shown.usage.measuring, false);
  assert.equal(shown.usage.measuredAt, 20);
});

test("an idle answer from before a new walk cannot put back idle after the stream said measuring", () => {
  // A new walk leaves `measuredAt` where the last one left it, so it cannot order these two.
  const measuring = walk(30, true, 20);
  const staleIdle = walk(10, false, 20);
  assert.equal(mergeStorageHealth(measuring, staleIdle).usage.measuring, true);
});

test("a walk that failed ends its measuring, though it moved no measuredAt", () => {
  const measuring = walk(30, true, 20);
  const failed = walk(30, false, 20, "du: permission denied");
  const shown = mergeStorageHealth(measuring, failed);
  assert.equal(shown.usage.measuring, false, "the page is not left on Measuring…");
  assert.equal(shown.usage.error, "du: permission denied");
});

test("a newer walk, starting or finished, still replaces what is shown", () => {
  assert.equal(mergeStorageHealth(walk(10, false, 20), walk(30, true, 20)).usage.measuring, true, "a new walk starting");
  assert.equal(mergeStorageHealth(walk(30, true, 20), walk(30, false, 40)).usage.measuredAt, 40, "that walk finishing");
  assert.equal(mergeStorageHealth(null, walk(null, true, null)).usage.measuring, true);
});

test("a delayed read keeps the selected total and limit occurrence together, while delivering other changes", () => {
  const current = walk(10, false, 20);
  current.usage.updatedAt = 40;
  const [space, limit] = current.problems;
  for (const over of [true, false]) {
    const shown = {...current, problems: over ? [limit!] : []};
    const read = {...current, usage: {...current.usage, updatedAt: 30, totalBytes: 10},
      problems: over ? [space!] : [space!, limit!], limits: {...current.limits, poolKeepWarm: 7}};
    const merged = mergeStorageHealth(shown, read);
    assert.equal(merged.usage, shown.usage);
    assert.deepEqual(merged.problems, over ? [space, limit] : [space]);
    assert.equal(merged.limits, read.limits);
  }
});

test("a later walk replaces the displayed total after clock rollback and rejects late responses", () => {
  const recorded = (sequence: number, startedAt: number, measuring: boolean, totalBytes: number) => {
    const health = walk(startedAt, measuring, measuring ? 5020 : startedAt + 20);
    health.usage.totalBytes = totalBytes;
    health.usage.reconcile = {sequence, startedAt, finishedAt: measuring ? null : startedAt + 20,
      trigger: "manual", outcome: "complete", durationMs: measuring ? null : 20,
      driftBytes: null, absDriftBytes: null, nextDueAt: null};
    return health;
  };
  const previous = recorded(7, 5000, false, 80);
  const starting = recorded(8, 4000, true, 80);
  const finished = recorded(8, 4000, false, 36);
  assert.equal(mergeStorageHealth(previous, starting).usage, starting.usage);
  assert.equal(mergeStorageHealth(previous, finished).usage, finished.usage);
  assert.equal(mergeStorageHealth(starting, previous).usage, starting.usage);
  assert.equal(mergeStorageHealth(finished, previous).usage, finished.usage);
  assert.equal(mergeStorageHealth(finished, starting).usage, finished.usage);
});

test("an answer taken before the held copies were read cannot blank a reading already shown", () => {
  const removedWorktrees = {automaticCleanupMode: "on" as const, holdDays: 3, heldCount: 1,
    evidenceCount: 1, dueCount: 0, awaitingApprovalCount: 0, nextPurgeAt: 100};
  const unread = walk(10, false, 20);
  unread.usage.categories = [{id: "removed-worktrees", bytes: 1}];
  const read = {...unread, removedWorktrees};
  assert.equal(mergeStorageHealth(read, unread).removedWorktrees, removedWorktrees);
  assert.equal(mergeStorageHealth(unread, read).removedWorktrees, removedWorktrees);
  // Also when the answer's measurement is the older one.
  const older = walk(5, false, 10);
  older.usage.categories = unread.usage.categories;
  assert.equal(mergeStorageHealth(read, older).removedWorktrees, removedWorktrees);
  // The row goes with the preview, and its reading goes with it.
  const off = walk(10, false, 20);
  off.usage.categories = [];
  assert.equal(mergeStorageHealth(read, off).removedWorktrees, undefined);
});

test("two updates from the same walk use ledger update time", () => {
  const older = walk(10, false, 20);
  const newer = { ...older, usage: { ...older.usage, updatedAt: 30 } };
  assert.equal(mergeStorageHealth(newer, older).usage.updatedAt, 30);
});

test("a mode switch wins when both deliveries have the same walk start and measuring state", () => {
  const ledger = walk(10, false, 20);
  ledger.usage.tracking = {mode: "ledger", watcher: "off", restored: true, pendingUnits: 0, unconfirmedUnits: 0};
  const walkOnly = walk(10, false, null);
  walkOnly.usage.tracking = {...ledger.usage.tracking, mode: "walk-only", restored: false};
  walkOnly.usage.totalBytes = null;
  walkOnly.usage.categories = [];
  walkOnly.usage.pools = [];
  assert.deepEqual(mergeStorageHealth(ledger, walkOnly).usage, walkOnly.usage);
});
