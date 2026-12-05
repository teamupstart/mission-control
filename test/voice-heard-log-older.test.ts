import assert from "node:assert/strict";
import test from "node:test";
import type { HeardEntry } from "../src/shared/voice-routing.ts";
import type { HeardLogEntry, HeardLogPage, HeardLogStatus } from "../src/shared/voice-heard-log.ts";
import { addNewerRows, addOlderPage, canShowOlder, newerRowsSince, nextOlderCursor, NO_OLDER_ROWS, olderForStatus, olderRowsToShow,
  settlingRowIds, type OlderRows } from "../src/web/lib/heard-log-older.ts";

// Show older in Recently heard (`src/web/lib/heard-log-older.ts`): pages of the heard log read by a
// cursor over the log alone, with every row the live list holds hidden by id, kept current by each
// poll's read from the live list upward and its read of settling rows by id. Each case reads a fake
// log that orders, pages, prunes and changes its epoch as `GET /api/voice/heard` does.

const T = Date.UTC(2026, 11, 4, 15);
const DAY = 86_400_000;
/** Reading the rows shortly after they were heard, well inside the seven days. */
const NOW = T + DAY;

function row(id: string, time: number, outcome: HeardEntry["outcome"] = "ignored"): HeardLogEntry {
  return { id, time, text: id, outcome, rule: "no-name", matchedName: null, pauseMs: null, detail: "", mode: "always-on", closest: null };
}

const sortKey = (a: HeardLogEntry, b: HeardLogEntry) => b.time - a.time || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * A log that pages as the daemon does: (time, id) descending, at most `maxEntries` kept by pruning
 * on insert, and a new epoch on Clear or a row saved below the newest.
 */
function fakeLog(initial: HeardLogEntry[], enabled = true, maxEntries = 5000) {
  let rows = [...initial];
  let epoch = 1;
  const sorted = () => [...rows].sort(sortKey);
  const status = (): HeardLogStatus => ({ enabled, retentionDays: 7, maxEntries, stored: rows.length, epoch: "e" + epoch });
  const pageOf = (below: HeardLogEntry[], limit: number): HeardLogPage => ({ ...status(), entries: below.slice(0, limit), more: below.length > limit });
  return {
    status,
    add(entry: HeardLogEntry) {
      const newest = sorted()[0];
      rows.push(entry);
      if (newest && sortKey(entry, newest) > 0) epoch++;
      rows = sorted().slice(0, maxEntries);
    },
    update(id: string, outcome: HeardEntry["outcome"]) {
      rows = rows.map(r => r.id === id ? { ...r, outcome } : r);
    },
    clear() {
      rows = [];
      epoch++;
    },
    page(cursor: { before: number; beforeId: string } | null, limit: number): HeardLogPage {
      return pageOf(sorted().filter(r => !cursor || r.time < cursor.before || (r.time === cursor.before && r.id < cursor.beforeId)), limit);
    },
    since(since: number, limit: number): HeardLogPage {
      return pageOf(sorted().filter(r => r.time >= since), limit);
    },
    ids(ids: readonly string[]): HeardLogPage {
      return pageOf(sorted().filter(r => ids.includes(r.id)), 500);
    },
  };
}
type FakeLog = ReturnType<typeof fakeLog>;

/** What Recently heard does on Show older: read the page below the last row read. */
function showOlder(older: OlderRows, log: FakeLog, limit = 100): OlderRows {
  return addOlderPage(older, log.page(nextOlderCursor(older), limit));
}

/**
 * What each Recently heard poll does to the rows held: check the epoch, read from the live list
 * upward, then read the settling rows by id.
 */
function poll(older: OlderRows, live: readonly HeardLogEntry[], log: FakeLog, now = NOW): OlderRows {
  const held = olderForStatus(older, log.status());
  const since = newerRowsSince(held, live);
  const refreshed = since === null ? held : addNewerRows(held, log.since(since, 500), now);
  return settlingRowIds(held, live).reduce((rows, ids) => addNewerRows(rows, log.ids(ids), now), refreshed);
}

/** No rows held, and the latest epoch seen still kept. */
const noRowsUnder = (epoch: string) => ({ ...NO_OLDER_ROWS, epoch });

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
  assert.deepEqual(ids(olderRowsToShow(poll(all, live, log), live, log.status(), NOW)), ["b", "old"]);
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
  const polled = poll(first, live, log);
  assert.deepEqual(ids(polled.rows), ["r6", "r5", "r4"]);
  const second = showOlder(polled, log, 2);
  assert.deepEqual(ids(olderRowsToShow(second, live, log.status(), NOW)), ["r3", "r2"]);
  const third = showOlder(second, log, 2);
  assert.deepEqual(ids(olderRowsToShow(third, live, log.status(), NOW)), ["r3", "r2", "r1", "r0"]);
  assert.equal(third.rows.filter(r => r.id === "r6").length, 1);
  assert.equal(canShowOlder(third, log.status()), false);
  // A row read twice, as a retried read can return, is kept once.
  assert.deepEqual(ids(addOlderPage(third, { entries: [row("r1", T + 1)], more: false, epoch: third.epoch! }).rows), ids(third.rows));
});

test("with logging off and saved rows, Show older is offered before the first read and reads them", () => {
  const log = fakeLog([row("s0", T), row("s1", T + 1), row("s2", T + 2)], false);
  // A restart emptied the live list, and new speech stays in memory only.
  const live = [row("memory-only", T + 100)];
  assert.equal(canShowOlder(NO_OLDER_ROWS, log.status()), true);
  const older = poll(showOlder(NO_OLDER_ROWS, log), live, log);
  assert.deepEqual(ids(olderRowsToShow(older, live, log.status(), NOW)), ["s2", "s1", "s0"]);
  assert.equal(canShowOlder(older, log.status()), false);
  // An empty log offers nothing, whatever the live list holds.
  assert.equal(canShowOlder(NO_OLDER_ROWS, fakeLog([]).status()), false);
  assert.equal(canShowOlder(NO_OLDER_ROWS, undefined), false);
});

test("a full log of 5,000 reads page by page to its end, each row once, the live 50 hidden", () => {
  const log = fakeLog(Array.from({ length: 5000 }, (_, i) => row(`r${String(i).padStart(4, "0")}`, T + Math.floor(i / 3))));
  const live = Array.from({ length: 50 }, (_, i) => row(`r${String(4999 - i).padStart(4, "0")}`, T + Math.floor((4999 - i) / 3)));
  let older = NO_OLDER_ROWS;
  let pages = 0;
  while (canShowOlder(older, log.status())) {
    const before = olderRowsToShow(older, live, log.status(), NOW).length;
    older = poll(showOlder(older, log), live, log);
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

test("speech that pushes more than the live list out while rows are held joins them before it leaves", () => {
  // 60 saved rows, the newest 50 live. Show older holds all 60, the live 50 hidden.
  const log = fakeLog(Array.from({ length: 60 }, (_, i) => row(`a${String(i).padStart(2, "0")}`, T + i)));
  const liveOf = () => log.page(null, 50).entries;
  let older = showOlder(NO_OLDER_ROWS, log);
  assert.deepEqual(ids(olderRowsToShow(older, liveOf(), log.status(), NOW)), ids(log.page(null, 60).entries).slice(50));
  // 51 new utterances, one poll after each: the first of them enters the live list and leaves it.
  for (let i = 0; i < 51; i++) {
    log.add(row(`n${String(i).padStart(2, "0")}`, T + 100 + i));
    older = poll(older, liveOf(), log);
  }
  const all = ids(log.page(null, 200).entries);
  assert.deepEqual(ids(olderRowsToShow(older, liveOf(), log.status(), NOW)), all.slice(50));
  assert.ok(ids(olderRowsToShow(older, liveOf(), log.status(), NOW)).includes("n00"));
  // The same burst between two polls: the read from the newest row held covers all of it.
  for (let i = 0; i < 60; i++) log.add(row(`b${String(i).padStart(2, "0")}`, T + 200 + i));
  older = poll(older, liveOf(), log);
  assert.deepEqual(ids(olderRowsToShow(older, liveOf(), log.status(), NOW)), ids(log.page(null, 300).entries).slice(50));
  assert.equal(older.loaded, true);
});

test("a row read again replaces the copy held, so one that settled while live leaves with its outcome", () => {
  const log = fakeLog(Array.from({ length: 3 }, (_, i) => row(`r${i}`, T + i)));
  let live = [row("r2", T + 2, "pending")];
  log.update("r2", "pending");
  let older = poll(showOlder(NO_OLDER_ROWS, log), live, log);
  log.update("r2", "sent");
  older = poll(older, live, log);
  live = [];
  assert.deepEqual(olderRowsToShow(older, live, log.status(), NOW).map(r => [r.id, r.outcome]),
    [["r2", "sent"], ["r1", "ignored"], ["r0", "ignored"]]);
});

test("Clear from any window changes the epoch, and the held rows are dropped at the next poll", () => {
  const log = fakeLog([row("s0", T), row("s1", T + 1)]);
  const older = showOlder(NO_OLDER_ROWS, log);
  assert.equal(older.rows.length, 2);
  log.clear();
  const polled = poll(older, [], log);
  assert.deepEqual(polled, noRowsUnder(log.status().epoch));
  assert.equal(canShowOlder(polled, log.status()), false);
  // A page read after the clear, while the rows read before it are still held, drops them.
  assert.deepEqual(addOlderPage(older, log.page(null, 100)), noRowsUnder(older.epoch!));
});

test("a page read before a Clear from another window that arrives after the poll dropped the rows is refused", () => {
  const log = fakeLog([row("s0", T), row("s1", T + 1), row("s2", T + 2)]);
  // The panel reads one page and asks for the next; that read is answered before the Clear.
  const older = poll(showOlder(NO_OLDER_ROWS, log, 1), [], log);
  const pending = log.page(nextOlderCursor(older), 1);
  log.clear();
  // The poll sees the new epoch and drops the rows, then the page read before the Clear arrives.
  const polled = poll(older, [], log);
  assert.equal(polled.loaded, false);
  assert.deepEqual(addOlderPage(polled, pending), polled);
  assert.deepEqual(olderRowsToShow(addOlderPage(polled, pending), [], log.status(), NOW), []);
  // Before any status was seen, a first page is taken as it comes.
  assert.equal(addOlderPage(NO_OLDER_ROWS, pending).rows.length, 1);
});

test("a capture saved among the held rows changes the epoch, and Show older reads it in place from the newest", () => {
  const log = fakeLog([row("a", T), row("c", T + 2), row("d", T + 3)]);
  const older = showOlder(NO_OLDER_ROWS, log);
  log.add(row("b", T + 1));
  const polled = poll(older, [], log);
  assert.deepEqual(polled, noRowsUnder(log.status().epoch));
  assert.equal(canShowOlder(polled, log.status()), true);
  assert.deepEqual(ids(showOlder(polled, log).rows), ["d", "c", "b", "a"]);
  // Saved above the newest row keeps the epoch: it is read by the next poll.
  const epoch = log.status().epoch;
  log.add(row("e", T + 4));
  assert.equal(log.status().epoch, epoch);
});

test("a read above the held rows that cannot hold them all drops them to be read again", () => {
  const log = fakeLog([row("a", T)]);
  const older = showOlder(NO_OLDER_ROWS, log);
  assert.deepEqual(addNewerRows(older, { ...log.status(), entries: [row("b", T + 1)], more: true }, NOW), noRowsUnder(older.epoch!));
  assert.equal(newerRowsSince(NO_OLDER_ROWS, [row("x", T)]), null);
  assert.equal(newerRowsSince(older, [row("x", T - 5)]), T - 5);
  assert.equal(newerRowsSince(older, [row("x", T + 5)]), T);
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
  const older = addOlderPage(NO_OLDER_ROWS, { entries: [row("x", T + 1), row("w", T)], more: true, epoch: "e1" });
  assert.deepEqual(nextOlderCursor(older), { before: T, beforeId: "w" });
  assert.deepEqual([older.loaded, older.more, older.epoch], [true, true, "e1"]);
});

test("a held row whose card settles after a newer row joined the held rows shows its settled outcome", () => {
  // "queued" waits behind a busy agent. The live list lets it go, then newer speech joins the held
  // rows above it, so the read from the live list upward no longer reaches it.
  const log = fakeLog([row("queued", T, "queued"), row("a", T + 1), row("b", T + 2)]);
  let older = poll(showOlder(NO_OLDER_ROWS, log), [row("b", T + 2)], log);
  log.add(row("c", T + 3));
  older = poll(older, [row("c", T + 3)], log);
  assert.equal(older.rows[0]?.id, "c");
  assert.deepEqual(settlingRowIds(older, [row("c", T + 3)]), [["queued"]]);
  log.update("queued", "sent");
  older = poll(older, [row("c", T + 3)], log);
  assert.deepEqual(olderRowsToShow(older, [row("c", T + 3)], log.status(), NOW).map(r => [r.id, r.outcome]),
    [["b", "ignored"], ["a", "ignored"], ["queued", "sent"]]);
  assert.deepEqual(settlingRowIds(older, [row("c", T + 3)]), []);
  // A row the live list still shows is read from memory, never by id.
  assert.deepEqual(settlingRowIds(older, [row("queued", T, "pending")]), []);
});

test("every settling held row is read again, in batches one read can name, however many there are", () => {
  // 250 messages queued behind a busy agent, all below the live list, then the oldest settles.
  const log = fakeLog(Array.from({ length: 250 }, (_, i) => row(`q${String(i).padStart(3, "0")}`, T + i, "queued")));
  const live = [row("live", T + 1000)];
  let older = poll(showOlder(NO_OLDER_ROWS, log, 500), live, log);
  const batches = settlingRowIds(older, live);
  assert.deepEqual(batches.map(batch => batch.length), [100, 100, 50]);
  assert.equal(new Set(batches.flat()).size, 250);
  log.update("q000", "sent");
  older = poll(older, live, log);
  assert.equal(older.rows.find(r => r.id === "q000")?.outcome, "sent");
  assert.equal(settlingRowIds(older, live).flat().length, 249);
});

test("held rows stay within the log's count and age limits while speech goes on, and nothing past them is offered", () => {
  const log = fakeLog(Array.from({ length: 5 }, (_, i) => row(`r${i}`, T + i)), true, 5);
  let older = showOlder(NO_OLDER_ROWS, log);
  assert.equal(older.rows.length, 5);
  for (let i = 5; i < 12; i++) {
    log.add(row(`r${i}`, T + i));
    older = poll(older, [], log);
  }
  // The log keeps the newest five; so do the held rows, with no older page offered past them.
  assert.deepEqual(ids(older.rows), ["r11", "r10", "r9", "r8", "r7"]);
  assert.deepEqual(ids(older.rows), ids(log.page(null, 100).entries));
  assert.equal(canShowOlder(older, log.status()), false);
  // A row past the seven days goes from the held rows at the next poll, as the log deletes it.
  const later = poll(older, [], log, T + 8 + 7 * DAY);
  assert.deepEqual(ids(later.rows), ["r11", "r10", "r9", "r8"]);
});
