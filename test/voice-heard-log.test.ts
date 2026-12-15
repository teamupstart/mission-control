import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { HeardEntry, VoiceCard } from "../src/shared/voice-routing.ts";
import type { HeardCaptureMode } from "../src/shared/voice-heard-log.ts";
import { heardCaptureMode, VOICE_MODES } from "../src/shared/voice.ts";
import { tempDir } from "./temp-root.mjs";

// The heard log's store (`src/server/voice/heard-log.ts`) and how Recently heard drives it: a row
// is inserted when a capture is recorded, every later change is an UPDATE by id, and pruning runs
// on insert, at startup and on Clear only.

const home = tempDir("mission-voice-heard-log-");
process.env.HARNESS_HOME = home;

// A database the previous release wrote: schema 115, no `voice_heard_log` table.
const raw = new DatabaseSync(join(home, "harness.db"));
raw.exec("PRAGMA user_version = 115;");
raw.close();

const { openDb, closeDb, CURRENT_DATABASE_SCHEMA_VERSION } = await import("../src/server/db.ts");
const { VoiceHeardLog } = await import("../src/server/voice/heard-log.ts");
const { RecentlyHeard } = await import("../src/server/voice/router.ts");
const { closestRosterName, HEARD_LOG_MAX_ENTRIES, HEARD_LOG_RETENTION_MS } = await import("../src/shared/voice-heard-log.ts");
const { readLogDatabase } = await import("../scripts/voice-spike/heard-log-report.mjs");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60_000;
const START = Date.UTC(2026, 11, 4, 12);
let clock = START;
let enabled = true;
let roster = [{ name: "Sidekick" }, { name: "Steve" }];

function makeLog(options: { maxEntries?: number; mode?: HeardCaptureMode | null; walRetryMs?: number } = {}) {
  return new VoiceHeardLog({ ...options, enabled: () => enabled, roster: () => roster,
    mode: () => options.mode ?? "always-on", now: () => clock });
}

/** Recently heard with the log behind it, as the voice routes wire them. */
function heardWith(log: InstanceType<typeof VoiceHeardLog>) {
  const heard = new RecentlyHeard();
  heard.log = log;
  return heard;
}

let serial = 0;
function entry(text: string, patch: Partial<HeardEntry> = {}): HeardEntry {
  return { id: `e-${String(++serial).padStart(6, "0")}`, time: clock, text, outcome: "ignored", rule: "no-name",
    matchedName: null, pauseMs: null, detail: "", ...patch };
}

function card(id: string, state: VoiceCard["state"], detail?: string): VoiceCard {
  return { id, state, parts: [], deadline: null, candidates: [], reason: "exact", openQuestions: 0, ...(detail && { detail }) };
}

/** Every row on disk, whatever its age: what a read may not show yet but the file still holds. */
const onDisk = () => openDb().prepare("SELECT id, heard_at, text, outcome, detail FROM voice_heard_log ORDER BY heard_at DESC, id DESC")
  .all() as { id: string; heard_at: number; text: string; outcome: string; detail: string }[];
/**
 * Let the end-of-step updates already deferred run. Recently heard queues each with setImmediate,
 * and immediates run first in, first out, so this one runs after them on any machine; a timer
 * can fire first when the event loop is slow.
 */
const tick = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
  openDb().exec("DELETE FROM voice_heard_log");
  clock = START;
  enabled = true;
  roster = [{ name: "Sidekick" }, { name: "Steve" }];
});

test("a database from before the heard log gains the empty table on open", () => {
  const d = openDb();
  const table = d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'voice_heard_log'").get() as { name: string } | undefined;
  assert.equal(table?.name, "voice_heard_log");
  assert.equal((d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 116);
  assert.equal(onDisk().length, 0);
});

test("every outcome is kept as text with its mode, rule, prefix and the nearest roster name", () => {
  const log = makeLog();
  const heard = heardWith(log);
  heard.record(entry("Hey sidekick, let's dispatch the fix."), "push-to-talk");
  clock += 1000;
  heard.record(entry("Um, Steve, check the build", { outcome: "pending", rule: "recovered-prefix", matchedName: "Steve", prefix: "Um, " }));
  clock += 1000;
  heard.record(entry("Yeah.", { rule: "no-name" }), "always-on");
  const page = log.list();
  assert.equal(page.stored, 3);
  assert.equal(page.enabled, true);
  assert.deepEqual(page.entries.map(row => [row.text, row.mode, row.outcome, row.rule, row.matchedName, row.prefix ?? null, row.closest]), [
    ["Yeah.", "always-on", "ignored", "no-name", null, null, null],
    // The router passed no mode: the log reads how the current capture opens.
    ["Um, Steve, check the build", "always-on", "pending", "recovered-prefix", "Steve", "Um, ", { name: "Steve", position: 2, match: "exact" }],
    ["Hey sidekick, let's dispatch the fix.", "push-to-talk", "ignored", "no-name", null, null, { name: "Sidekick", position: 2, match: "exact" }],
  ]);
});

test("the row takes what the routing step set after recording, then every card change", async () => {
  const log = makeLog();
  const heard = heardWith(log);
  // The router records first and then fills in why the speech was dropped.
  const dropped = entry("Hey Sidekick, are you there", { rule: "ignored" });
  heard.record(dropped);
  dropped.rule = "late-name";
  dropped.matchedName = "Sidekick";
  assert.equal(log.list().entries[0]?.rule, "ignored");
  await tick();
  assert.deepEqual([log.list().entries[0]?.rule, log.list().entries[0]?.matchedName], ["late-name", "Sidekick"]);

  // A routed entry changes in place, then its card is published: the row follows each change.
  clock += 1000;
  const routed = entry("Steve, check the build", { outcome: "pending", rule: "exact", matchedName: "Steve" });
  heard.record(routed, "always-on");
  routed.outcome = "sent";
  routed.detail = "delivered";
  heard.recordCard(card(routed.id, "sent"));
  const row = log.list().entries.find(saved => saved.id === routed.id);
  assert.deepEqual([row?.outcome, row?.matchedName, row?.detail], ["sent", "Steve", "delivered"]);
});

test("a resend's memory-only fields never reach disk: the row keeps its fixed columns and the command's rule", () => {
  const log = makeLog();
  const heard = heardWith(log);
  const source = entry("check the build", { message: { parts: [{ words: "check the build", recipient: null, outcome: "ignored" }] } });
  heard.record(source);
  clock += 1000;
  const command = entry("send that to Steve", { outcome: "pending", rule: "resend", matchedName: "Steve",
    resendOf: { id: source.id, heardAt: source.time, words: "check the build" } });
  heard.record(command);
  source.resentBy = { id: command.id, recipient: "Steve", state: "pending", at: command.time };
  heard.save(source);
  heard.save(command);
  const columns = (openDb().prepare("PRAGMA table_info(voice_heard_log)").all() as { name: string }[]).map(column => column.name);
  assert.deepEqual(columns.filter(name => /message|resen/u.test(name)), []);
  const rows = log.list().entries;
  assert.deepEqual(rows.map(row => [row.text, row.rule]), [["send that to Steve", "resend"], ["check the build", "no-name"]]);
  for (const row of rows) for (const field of ["message", "resentBy", "resendOf"]) assert.equal(field in row, false, field);
});

test("a queued entry that settles hours later, long after Recently heard let it go, still updates its row", () => {
  const log = makeLog();
  const heard = heardWith(log);
  const queued = entry("Steve, ship the release notes", { outcome: "queued", rule: "exact", matchedName: "Steve" });
  heard.record(queued);
  // Hundreds of later captures push it out of the in-memory list; nothing in memory follows it.
  for (let i = 0; i < 300; i++) {
    clock += 1000;
    heard.record(entry(`later ${i}`));
  }
  assert.equal(heard.list().some(held => held.id === queued.id), false);
  // The delivery waits behind a busy agent for two days, then the outbox publishes its card.
  clock += 2 * DAY;
  heard.recordCard(card(queued.id, "sent", "delivered after the turn"));
  const row = log.list({ limit: 500 }).entries.find(saved => saved.id === queued.id);
  assert.deepEqual([row?.outcome, row?.detail, row?.rule, row?.matchedName, row?.mode, row?.closest?.name],
    ["sent", "delivered after the turn", "exact", "Steve", "always-on", "Steve"]);
  // A card without detail keeps the detail the row has.
  heard.recordCard(card(queued.id, "failed"));
  assert.deepEqual(onDisk().find(saved => saved.id === queued.id)?.detail, "delivered after the turn");
});

test("an entry that changes without a card change is saved as it leaves Recently heard", () => {
  const log = makeLog();
  const heard = heardWith(log);
  // An answer a footer window confirms settles the entry with no card of its own.
  const answer = entry("Steve, option two", { outcome: "pending", rule: "voice-answer" });
  heard.record(answer);
  answer.outcome = "sent";
  assert.equal(log.list().entries[0]?.outcome, "pending");
  for (let i = 0; i < 50; i++) {
    clock += 1000;
    heard.record(entry(`later ${i}`));
  }
  assert.equal(onDisk().find(saved => saved.id === answer.id)?.outcome, "sent");
});

test("an update never inserts: a pruned or cleared row stays gone, and one recorded while the log was off is never added", () => {
  const log = makeLog({ maxEntries: 2 });
  const pruned = entry("Steve, check the build", { outcome: "pending" });
  log.insert(pruned);
  clock += 1000;
  log.insert(entry("second"));
  clock += 1000;
  log.insert(entry("third"));
  assert.deepEqual(onDisk().map(row => row.text), ["third", "second"]);
  pruned.outcome = "sent";
  log.update(pruned);
  log.updateOutcome(pruned.id, "sent", "delivered");
  assert.deepEqual(onDisk().map(row => row.text), ["third", "second"]);

  const cleared = entry("Sidekick, run the tests", { outcome: "pending" });
  log.insert(cleared);
  log.clear();
  cleared.outcome = "sent";
  log.update(cleared);
  log.updateOutcome(cleared.id, "sent");
  assert.equal(onDisk().length, 0);

  enabled = false;
  const unlogged = entry("Steve, said while the log was off", { outcome: "queued" });
  log.insert(unlogged);
  enabled = true;
  unlogged.outcome = "sent";
  log.update(unlogged);
  log.updateOutcome(unlogged.id, "sent");
  assert.equal(onDisk().length, 0);
});

test("a failing log write never stops routing and never prints what was heard", async t => {
  // Let end-of-step updates the earlier tests deferred run first, so only this test's writes are counted.
  await tick();
  const warn = t.mock.method(console, "warn", () => {});
  const log = makeLog();
  const heard = heardWith(log);
  const d = openDb();
  // Every write now fails: the table the log writes to is gone.
  d.exec("ALTER TABLE voice_heard_log RENAME TO voice_heard_log_away");
  t.after(() => d.exec("ALTER TABLE voice_heard_log_away RENAME TO voice_heard_log"));
  const spoken = "Steve, check the vault build 4417";
  const routed = entry(spoken, { outcome: "pending", rule: "exact", matchedName: "Steve" });
  heard.record(routed, "push-to-talk");
  routed.outcome = "sent";
  heard.recordCard(card(routed.id, "sent", "delivered"));
  // A card for an entry Recently heard no longer holds takes the by-id path, which fails the same way.
  heard.recordCard(card("long-gone", "failed", spoken));
  // The update deferred to the end of the routing step fails inside its timer without throwing.
  await tick();
  assert.deepEqual(heard.list().map(held => [held.id, held.text, held.outcome]), [[routed.id, spoken, "sent"]]);
  // A log built while the table is missing starts anyway: its startup prune fails the same way.
  assert.doesNotThrow(() => makeLog());
  // Reading the roster for the nearest name is part of the write, and its failure is kept there too.
  roster = new Proxy([], { get: () => { throw new Error("roster unavailable"); } });
  const second = entry("Sidekick, rerun the other build 9921");
  heard.record(second);
  await tick();
  assert.deepEqual(heard.list().map(held => held.id), [second.id, routed.id]);
  const printed = warn.mock.calls.map(call => call.arguments.map(String).join(" "));
  // insert, the immediate card update, the by-id card update, the deferred update, the startup
  // prune, then the second insert (the roster) and its deferred update.
  assert.deepEqual(printed.map(line => line.replace(/^\[voice\] heard log write failed: /, "")), [
    ...Array(5).fill("Error: no such table: voice_heard_log"), "Error: roster unavailable", "Error: no such table: voice_heard_log"]);
  for (const line of printed) {
    for (const word of ["4417", "vault", "9921", "other build"]) assert.equal(line.includes(word), false, line);
  }
});

test("pruning runs on insert, at startup and on Clear only; a read hides what aged out and an update never moves a row", () => {
  const log = makeLog();
  const first = entry("first");
  log.insert(first);
  clock += 3 * DAY;
  log.insert(entry("second"));
  // Seven days after the first: a read no longer shows it, but nothing has deleted it yet.
  clock = START + HEARD_LOG_RETENTION_MS + 1;
  assert.deepEqual(log.list().entries.map(row => row.text), ["second"]);
  assert.equal(log.status().stored, 1);
  assert.deepEqual(onDisk().map(row => row.text), ["second", "first"]);
  // An update rewrites the row in place: no prune, and its age stays as it was heard.
  first.outcome = "sent";
  first.time = clock;
  log.update(first);
  assert.deepEqual(onDisk().map(row => [row.text, row.heard_at, row.outcome]), [["second", START + 3 * DAY, "ignored"], ["first", START, "sent"]]);
  assert.deepEqual(log.list().entries.map(row => row.text), ["second"]);
  // The next insert prunes it.
  log.insert(entry("third"));
  assert.deepEqual(onDisk().map(row => row.text), ["third", "second"]);
  // Nothing written for days: the next daemon start prunes what aged out meanwhile.
  clock = START + 3 * DAY + HEARD_LOG_RETENTION_MS + 1;
  assert.equal(onDisk().length, 2);
  makeLog();
  assert.deepEqual(onDisk().map(row => row.text), ["third"]);
});

test("at most 5,000 entries are kept, the newest by time and id; a late capture ranked outside them is stored and pruned at once", () => {
  assert.equal(HEARD_LOG_MAX_ENTRIES, 5000);
  const insert = openDb().prepare(`INSERT INTO voice_heard_log (id, heard_at, text, outcome, rule, updated_at)
    VALUES (?, ?, ?, 'ignored', 'no-name', ?)`);
  openDb().exec("BEGIN");
  for (let i = 0; i < HEARD_LOG_MAX_ENTRIES; i++) insert.run(`bulk-${String(i).padStart(5, "0")}`, START - DAY + i, `bulk ${i}`, START);
  openDb().exec("COMMIT");
  const log = makeLog();
  assert.equal(log.status().stored, 5000);
  log.insert(entry("newest"));
  assert.equal(onDisk().length, 5000);
  assert.equal(onDisk().at(-1)?.id, "bulk-00001");

  // Heard before everything kept: inserted, then pruned as the 5,001st. Its later card writes nothing.
  const late = entry("Steve, a late capture", { time: START - 2 * DAY, outcome: "pending" });
  log.insert(late);
  assert.equal(onDisk().length, 5000);
  assert.equal(onDisk().some(row => row.id === late.id), false);
  late.outcome = "sent";
  log.update(late);
  log.updateOutcome(late.id, "sent");
  assert.equal(onDisk().some(row => row.id === late.id), false);

  // A tie on time at the cap's edge goes by id: the higher id is the newer, so the cut falls
  // between the two tied rows.
  const edge = onDisk().at(-1)!;
  insert.run("bulk-00001z", edge.heard_at, "tied with the oldest", START);
  log.insert(entry("another late capture", { time: START - 3 * DAY }));
  assert.equal(onDisk().length, 5000);
  assert.equal(onDisk().at(-1)?.id, "bulk-00001z");
  assert.equal(onDisk().some(row => row.id === "bulk-00001"), false);

  // A full log pages to its end by the cursor: every row once, newest first.
  const read: string[] = [];
  let cursor: { before: number; beforeId: string } | undefined;
  for (;;) {
    const page = log.list({ limit: 500, ...cursor });
    read.push(...page.entries.map(row => row.id));
    const last = page.entries.at(-1);
    if (!page.more || !last) break;
    cursor = { before: last.time, beforeId: last.id };
  }
  assert.deepEqual(read, onDisk().map(row => row.id));

  // A smaller cap at startup trims at once.
  makeLog({ maxEntries: 3 });
  assert.equal(onDisk().length, 3);
});

test("a page reads newest first by time and id from a cursor, so ties split across pages are neither skipped nor repeated", () => {
  const log = makeLog();
  const tie = START + 5000;
  for (const id of ["t-a", "t-b", "t-c"]) log.insert({ ...entry(`tied ${id}`), id, time: tie });
  for (let i = 0; i < 3; i++) log.insert(entry(`utterance ${i}`, { time: START + i * 1000 }));
  const first = log.list({ limit: 2 });
  assert.deepEqual(first.entries.map(row => row.id), ["t-c", "t-b"]);
  assert.equal(first.more, true);
  const second = log.list({ limit: 2, before: tie, beforeId: "t-b" });
  assert.deepEqual(second.entries.map(row => row.text), ["tied t-a", "utterance 2"]);
  const third = log.list({ limit: 2, before: START + 2000, beforeId: second.entries[1]!.id });
  assert.deepEqual(third.entries.map(row => row.text), ["utterance 1", "utterance 0"]);
  assert.equal(third.more, false);
  assert.deepEqual(log.list({ since: START + 2000 }).entries.map(row => row.text), ["tied t-c", "tied t-b", "tied t-a", "utterance 2"]);
  assert.deepEqual(log.list({ before: START + 2000 }).entries.map(row => row.text), ["utterance 1", "utterance 0"]);
});

test("the log survives a daemon restart", () => {
  const log = makeLog({ mode: "push-to-talk" });
  log.insert(entry("Mm. Sidekick."));
  closeDb();
  const restarted = makeLog();
  const [row] = restarted.list().entries;
  assert.equal(row?.text, "Mm. Sidekick.");
  assert.equal(row?.mode, "push-to-talk");
  assert.deepEqual(row?.closest, { name: "Sidekick", position: 2, match: "exact" });
});

test("a typed practice line is stored with no capture mode and read back as typed", () => {
  const log = makeLog({ mode: "push-to-talk" });
  log.insert(entry("Echo, hello", { id: "typed:3f0c", typed: true }));
  clock += 1000;
  log.insert(entry("Echo, second", { id: "typed:3f0d:2", typed: true }));
  clock += 1000;
  log.insert(entry("Steve, check the build"));
  closeDb();
  assert.deepEqual(makeLog().list().entries.map(row => [row.id, row.mode, row.typed ?? false]), [
    ["e-" + String(serial).padStart(6, "0"), "push-to-talk", false],
    ["typed:3f0d:2", null, true],
    ["typed:3f0c", null, true],
  ]);
});

test("with the log off nothing is inserted or updated, and rows saved earlier stay readable", () => {
  const log = makeLog();
  const heard = heardWith(log);
  const settling = entry("Steve, check the build", { outcome: "pending" });
  heard.record(settling);
  enabled = false;
  heard.record(entry("Steve, while the log is off"));
  settling.outcome = "sent";
  heard.recordCard(card(settling.id, "sent", "delivered"));
  const page = log.list();
  assert.equal(page.enabled, false);
  assert.equal(page.stored, 1);
  assert.deepEqual(page.entries.map(row => [row.text, row.outcome, row.detail]), [["Steve, check the build", "pending", ""]]);
  // Back on, the next change to a kept row is written.
  enabled = true;
  heard.recordCard(card(settling.id, "sent", "delivered"));
  assert.equal(log.list().entries[0]?.outcome, "sent");
});

test("Clear deletes every entry, a later card change writes nothing back, and no text is left on disk", async t => {
  const log = makeLog({ walRetryMs: 10 });
  const heard = heardWith(log);
  const marker = `quartz heron ${serial}`;
  const settling = entry(`Steve, check the build ${marker}`, { outcome: "pending" });
  heard.record(entry(`Yeah. ${marker}`));
  heard.record(settling);
  // A rewrite leaves a superseded copy of the row behind unless it is zeroed.
  settling.outcome = "cancelled";
  settling.detail = "cancelled by voice";
  heard.recordCard(card(settling.id, "cancelled", "cancelled by voice"));
  assert.equal(onDisk().length, 2);
  const holding = () => readdirSync(home, { withFileTypes: true })
    .filter(file => file.isFile() && readFileSync(join(home, file.name)).includes(marker)).map(file => file.name);
  assert.ok(holding().length > 0);
  log.clear();
  settling.outcome = "sent";
  heard.recordCard(card(settling.id, "sent"));
  assert.equal(onDisk().length, 0);
  assert.equal(log.status().stored, 0);
  // A concurrent checkpoint can make TRUNCATE return busy. Let Clear's retry empty the WAL.
  await t.waitFor(() => assert.equal(statSync(join(home, "harness.db-wal")).size, 0), { timeout: 5_000 });
  assert.deepEqual(holding(), []);
});

test("Clear empties the write-ahead log, and tries again while another reader holds it open", async () => {
  const log = new VoiceHeardLog({ enabled: () => true, roster: () => roster, mode: () => "always-on", now: () => clock, walRetryMs: 10 });
  const marker = `amber kestrel ${serial}`;
  log.insert(entry(`Steve, ${marker}`));
  const wal = join(home, "harness.db-wal");
  assert.ok(readFileSync(wal).includes(marker));
  // A reader in a transaction, as a backup or the report script can be, keeps the WAL in use.
  const reader = new DatabaseSync(join(home, "harness.db"), { readOnly: true });
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) AS n FROM voice_heard_log").get();
    log.clear();
    assert.equal(log.status().stored, 0);
    assert.ok(statSync(wal).size > 0);
    reader.exec("COMMIT");
    for (let i = 0; i < 250 && statSync(wal).size > 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(statSync(wal).size, 0);
    assert.equal(readdirSync(home, { withFileTypes: true }).filter(file => file.isFile()
      && readFileSync(join(home, file.name)).includes(marker)).length, 0);
  } finally {
    reader.close();
  }
});

test("the epoch changes at startup, on Clear, and when a new capture is saved below the newest row, and only then", () => {
  const log = makeLog();
  const first = log.status().epoch;
  const earliest = entry("Mm, first");
  log.insert(earliest);
  clock += 10;
  log.insert(entry("Mm, second"));
  // The same capture recorded again keeps its row, so nothing was saved among the others.
  log.insert(earliest);
  assert.equal(log.status().epoch, first);
  log.insert(entry("Mm, late", { time: clock - 5 }));
  const late = log.status().epoch;
  assert.notEqual(late, first);
  clock += 10;
  log.insert(entry("Mm, third"));
  assert.equal(log.status().epoch, late);
  // Heard in the same millisecond as the newest row, it sorts below it by id.
  log.insert(entry("Mm, tied", { time: clock, id: "a-tied" }));
  const tied = log.status().epoch;
  assert.notEqual(tied, late);
  log.clear();
  const cleared = log.status().epoch;
  assert.notEqual(cleared, tied);
  closeDb();
  assert.notEqual(makeLog().status().epoch, cleared);
});

test("the report script reads the stored log read-only, as the route returns it", () => {
  const log = makeLog({ mode: "push-to-talk" });
  log.insert(entry("Hey sidekick, let's dispatch the fix."));
  clock += 1000;
  log.insert(entry("Steve, check the build", { outcome: "sent", rule: "exact", matchedName: "Steve", pauseMs: 120 }));
  clock += 1000;
  log.insert(entry("Um, Bob", { outcome: "unsure", rule: "suggested-prefix", prefix: "Um, ", suggested: ["Bob", "Rob"] }));
  const fromRoute = log.list().entries.map(({ matchedReferenceName: _, ...row }) => row);
  const db = join(home, "harness.db");
  assert.deepEqual(readLogDatabase(db, 0, clock), fromRoute);
  assert.deepEqual(readLogDatabase(db, START + 1000, clock).map(row => row.text), ["Um, Bob", "Steve, check the build"]);
  // Seven days on, the first row is past its age: still in the file until the next prune, but
  // the report leaves it out as the route does.
  clock = START + HEARD_LOG_RETENTION_MS + 500;
  assert.equal(onDisk().length, 3);
  assert.deepEqual(readLogDatabase(db, 0, clock), log.list().entries.map(({ matchedReferenceName: _, ...row }) => row));
  assert.deepEqual(readLogDatabase(db, 0, clock).map(row => row.text), ["Um, Bob", "Steve, check the build"]);
});

test("each voice mode records one capture mode, and a capture held on the key is push-to-talk in any mode", () => {
  // The router (a capture and whether it was held) and the routes (the voice state alone) share this rule.
  assert.deepEqual(Object.fromEntries(VOICE_MODES.map(mode => [mode, heardCaptureMode(mode)])), {
    off: null, unavailable: null, listening: "always-on", muted: null,
    "auto-muted": "push-to-talk", "push-to-talk": "push-to-talk", "waiting-for-key": "push-to-talk",
  });
  for (const mode of VOICE_MODES) assert.equal(heardCaptureMode(mode, true), "push-to-talk", mode);
});

test("the nearest roster name is found within the first five words, exactly or by sound", () => {
  const names = [{ name: "Sidekick" }, { name: "Willow" }, { name: "Release Captain" }, { name: "Steve", isReferenceName: true as const }];
  assert.deepEqual(closestRosterName("Hey sidekick, let's dispatch", names), { name: "Sidekick", position: 2, match: "exact" });
  assert.deepEqual(closestRosterName("Yeah. Sidekick, I'm having issues", names), { name: "Sidekick", position: 2, match: "exact" });
  assert.deepEqual(closestRosterName("so um okay right, release captain, cut it", names), { name: "Release Captain", position: 5, match: "exact" });
  assert.deepEqual(closestRosterName("Okay Steven check the build", names), { name: "Steve", position: 2, match: "sound-alike", referenceName: true });
  assert.deepEqual(closestRosterName("Hey Steve's build broke", names), { name: "Steve", position: 2, match: "exact", referenceName: true });
  // A partial name is not the name, as when routing, and a name past the fifth word is out of reach.
  assert.equal(closestRosterName("Will you check the build", names), null);
  assert.equal(closestRosterName("one two three four five Sidekick", names), null);
  assert.equal(closestRosterName("Yeah.", names), null);
  // A call sign the recognizer splits or joins is the name said exactly, as when routing.
  const split = [{ name: "Bugfix" }, { name: "Buck" }, { name: "Release Captain" }];
  assert.deepEqual(closestRosterName("Bug fix, check the failing test.", split), { name: "Bugfix", position: 1, match: "exact" });
  assert.deepEqual(closestRosterName("Um releasecaptain cut it", split), { name: "Release Captain", position: 2, match: "exact" });
  assert.deepEqual(closestRosterName("Bug check the test", split), { name: "Buck", position: 1, match: "sound-alike" });
  // The exact name over the fewest words wins whatever the roster order, as when routing: "Bug fix the test" is for Bug.
  for (const roster of [[{ name: "Bugfix" }, { name: "Bug" }], [{ name: "Bug" }, { name: "Bugfix" }]]) {
    assert.deepEqual(closestRosterName("Bug fix the test", roster), { name: "Bug", position: 1, match: "exact" });
  }
  assert.deepEqual(closestRosterName("Bug fix's build broke", split), { name: "Bugfix", position: 1, match: "exact" });
  // The same word count, split elsewhere, is still exact rather than only a sound-alike.
  assert.deepEqual(closestRosterName("Bug fixbot, check it", [{ name: "Bugfix Bot" }]), { name: "Bugfix Bot", position: 1, match: "exact" });
});
