import assert from "node:assert/strict";
import test from "node:test";
import type { HeardLogEntry, HeardLogPage, HeardLogStatus } from "../src/shared/voice-heard-log.ts";
import { addOlderPage, canShowOlder, nextOlderCursor, NO_OLDER_ROWS, olderRowsToShow, type OlderRows } from "../src/web/lib/heard-log-older.ts";

// Show older in Recently heard (`src/web/lib/heard-log-older.ts`): pages of the heard log read by a
// cursor over the log alone, with every row the live list holds hidden by id. Each case reads a
// fake log that orders and pages as `GET /api/voice/heard` does.

const T = Date.UTC(2026, 11, 4, 15);
const DAY = 86_400_000;
/** Reading the rows shortly after they were heard, well inside the seven days. */
const NOW = T + DAY;

function row(id: string, time: number): HeardLogEntry {
  return { id, time, text: id, outcome: "ignored", rule: "no-name", matchedName: null, pauseMs: null, detail: "", mode: "always-on", closest: null };
}

/** A log that pages as the daemon does: (heard_at, id) descending, strictly below the cursor. */
function fakeLog(initial: HeardLogEntry[], enabled = true) {
  const rows = [...initial];
  const sorted = () => [...rows].sort((a, b) => b.time - a.time || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const status = (): HeardLogStatus => ({ enabled, retentionDays: 7, maxEntries: 5000, stored: rows.length });
  return {
    status,
    add: (entry: HeardLogEntry) => rows.push(entry),
    page(cursor: { before: number; beforeId: string } | null, limit: number): HeardLogPage {
      const below = sorted().filter(r => !cursor || r.time < cursor.before || (r.time === cursor.before && r.id < cursor.beforeId));
      return { ...status(), entries: below.slice(0, limit), more: below.length > limit };
    },
  };
}

/** What Recently heard does on Show older: read the page below the last row read. */
function showOlder(older: OlderRows, log: ReturnType<typeof fakeLog>, limit = 100): OlderRows {
  return addOlderPage(older, log.page(nextOlderCursor(older), limit));
}

const ids = (rows: readonly { id: string }[]) => rows.map(r => r.id);

test("a tie on heard time across the live list's end hides the live row by id and skips neither", () => {
  // "b" was heard first and has left the live list; "a" arrived second in the same millisecond and
  // is still live. The log orders the tie by id, so "a" sorts below "b".
  const log = fakeLog([row("old", T - 5), row("b", T), row("a", T), row("new", T + 5)]);
  const live = [row("new", T + 5), row("a", T)];
  const older = showOlder(NO_OLDER_ROWS, log, 2);
  assert.deepEqual(ids(olderRowsToShow(older, live, log.status(), NOW)), ["b"]);
  assert.equal(canShowOlder(older, log.status()), true);
  const all = showOlder(older, log, 2);
  assert.deepEqual(ids(olderRowsToShow(all, live, log.status(), NOW)), ["b", "old"]);
  assert.equal(canShowOlder(all, log.status()), false);
});

test("a late capture dated before the live list shows among the older rows at its time", () => {
  // The live list holds n3..n5. The late capture was saved straight into the log at its own time.
  const log = fakeLog([row("a1", T), row("a2", T + 1), row("late", T + 2), row("n3", T + 12), row("n4", T + 13), row("n5", T + 14)]);
  const live = [row("n5", T + 14), row("n4", T + 13), row("n3", T + 12)];
  const older = showOlder(NO_OLDER_ROWS, log);
  assert.deepEqual(ids(olderRowsToShow(older, live, log.status(), NOW)), ["late", "a2", "a1"]);
  assert.equal(older.more, false);
});

test("a new capture arriving while the panel is open joins the live list and never repeats below it", () => {
  const log = fakeLog(Array.from({ length: 6 }, (_, i) => row(`r${i}`, T + i)));
  let live = [row("r5", T + 5), row("r4", T + 4)];
  const first = showOlder(NO_OLDER_ROWS, log, 2);
  assert.deepEqual(ids(olderRowsToShow(first, live, log.status(), NOW)), []);
  // A new capture is saved and shown live while the older rows are open.
  log.add(row("r6", T + 6));
  live = [row("r6", T + 6), ...live];
  const second = showOlder(first, log, 2);
  assert.deepEqual(ids(olderRowsToShow(second, live, log.status(), NOW)), ["r3", "r2"]);
  const third = showOlder(second, log, 2);
  assert.deepEqual(ids(olderRowsToShow(third, live, log.status(), NOW)), ["r3", "r2", "r1", "r0"]);
  assert.equal(third.rows.some(r => r.id === "r6"), false);
  assert.equal(canShowOlder(third, log.status()), false);
  // A row read twice, as a retried read can return, is kept once.
  assert.deepEqual(ids(addOlderPage(third, { entries: [row("r1", T + 1)], more: false }).rows), ids(third.rows));
});

test("with logging off and saved rows, Show older is offered before the first read and reads them", () => {
  const log = fakeLog([row("s0", T), row("s1", T + 1), row("s2", T + 2)], false);
  // A restart emptied the live list, and new speech stays in memory only.
  const live = [row("memory-only", T + 100)];
  assert.equal(canShowOlder(NO_OLDER_ROWS, log.status()), true);
  const older = showOlder(NO_OLDER_ROWS, log);
  assert.deepEqual(ids(olderRowsToShow(older, live, log.status(), NOW)), ["s2", "s1", "s0"]);
  assert.equal(canShowOlder(older, log.status()), false);
  // An empty log offers nothing, whatever the live list holds.
  assert.equal(canShowOlder(NO_OLDER_ROWS, fakeLog([]).status()), false);
  assert.equal(canShowOlder(NO_OLDER_ROWS, undefined), false);
});

test("a full log of 5,000 reads page by page to its end, each row once, the live 50 hidden", () => {
  const log = fakeLog(Array.from({ length: 5000 }, (_, i) => row(`r${String(i).padStart(4, "0")}`, T + Math.floor(i / 3))));
  const live = Array.from({ length: 50 }, (_, i) => row(`r${String(4999 - i).padStart(4, "0")}`, 0));
  let older = NO_OLDER_ROWS;
  let pages = 0;
  while (canShowOlder(older, log.status())) {
    const before = olderRowsToShow(older, live, log.status(), NOW).length;
    older = showOlder(older, log);
    pages++;
    // Every page adds rows: a page of 100 holds at most the 50 live ones.
    assert.ok(olderRowsToShow(older, live, log.status(), NOW).length >= before + 50);
  }
  assert.equal(pages, 50);
  const shown = olderRowsToShow(older, live, log.status(), NOW);
  assert.equal(shown.length, 4950);
  assert.equal(new Set(ids(shown)).size, 4950);
  assert.deepEqual(ids(shown), ids(log.page(null, 5000).entries).slice(50));
});

test("a row read while kept is hidden once it ages past the log's retention, as the log no longer returns it", () => {
  const log = fakeLog([row("week-old", T), row("fresh", T + 3 * DAY)]);
  const older = showOlder(NO_OLDER_ROWS, log);
  assert.deepEqual(ids(olderRowsToShow(older, [], log.status(), T + 7 * DAY)), ["fresh", "week-old"]);
  assert.deepEqual(ids(olderRowsToShow(older, [], log.status(), T + 7 * DAY + 1)), ["fresh"]);
  // Before the first status read, the shipped seven days apply.
  assert.deepEqual(ids(olderRowsToShow(older, [], undefined, T + 7 * DAY + 1)), ["fresh"]);
});

test("the next page starts strictly below the last row read, and a fresh panel reads from the newest", () => {
  assert.equal(nextOlderCursor(NO_OLDER_ROWS), null);
  const older = addOlderPage(NO_OLDER_ROWS, { entries: [row("x", T + 1), row("w", T)], more: true });
  assert.deepEqual(nextOlderCursor(older), { before: T, beforeId: "w" });
  assert.deepEqual([older.loaded, older.more], [true, true]);
});
