import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";

const home = tempDir("voice-call-holds-");
// Set before importing anything that resolves the state dir.
process.env.MISSION_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { CallHoldQueue, databaseCallHoldStore, memoryCallHoldStore } = await import("../src/server/voice/call-holds.ts");
const { CALL_HOLD_LIMIT, estimatedSpeechMs, playLength } = await import("../src/shared/voice-call-holds.ts");
type HeldLine = import("../src/shared/voice-call-holds.ts").HeldLine;
type HeldPlaybackOutcome = import("../src/server/voice/call-holds.ts").HeldPlaybackOutcome;

before(() => ensureNativeStateLockAddon());
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => openDb().exec("DELETE FROM voice_call_holds; DELETE FROM voice_call_hold_state;"));

/** A player that records what it was asked to play and ends each line when the test says so. */
function fakePlayer(refuse?: string) {
  const played: HeldLine[] = [];
  let finish: ((outcome: HeldPlaybackOutcome) => void) | null = null;
  let stops = 0;
  return {
    played, get stops() { return stops; },
    end(outcome: HeldPlaybackOutcome = "finished") { const done = finish; finish = null; done?.(outcome); },
    player: {
      play(line: HeldLine, done: (outcome: HeldPlaybackOutcome) => void) {
        if (refuse) return refuse;
        played.push(line);
        finish = done;
        return null;
      },
      stop() { stops++; },
    },
  };
}

function queue(options: { store?: ReturnType<typeof memoryCallHoldStore>; refuse?: string } = {}) {
  let clock = Date.UTC(2026, 11, 10, 17, 41);
  const store = options.store ?? memoryCallHoldStore();
  const playback = fakePlayer(options.refuse);
  let changes = 0;
  const held = new CallHoldQueue({ store, wallNow: () => clock, changed: () => { changes++; }, player: playback.player });
  return { held, store, playback, advance: (ms: number) => { clock += ms; }, now: () => clock, changes: () => changes };
}

const line = (name: string, text: string, kind: HeldLine["kind"] = "reply") =>
  ({ speaker: "session:" + name, name, voiceId: "supertonic-3/F1", kind, text });

test("a play length estimate reads about 150 words a minute and prints as minutes and seconds", () => {
  assert.equal(estimatedSpeechMs("Phase 1 is merged. Phase 2 can start."), 8 * 400 + 300);
  assert.equal(estimatedSpeechMs("Done."), 1000, "at least a second");
  assert.equal(estimatedSpeechMs("I’m on it."), 1200, "a contraction is one word");
  assert.equal(playLength(28_000), "0:28");
  assert.equal(playLength(27_100), "0:28", "rounded up");
  assert.equal(playLength(65_000), "1:05");
});

test("a call holds lines oldest first, counts them, and its end changes nothing but the banner", () => {
  const { held, advance, now } = queue();
  const { source, ...initial } = held.summary();
  assert.deepEqual(initial, { active: false, since: null, unread: 0, total: 0, dropped: 0, playing: null, playError: null, revision: 0 });
  assert.match(source, /^[0-9a-f-]{36}$/u, "each queue counts its revisions under its own source");
  assert.notEqual(new CallHoldQueue({ store: memoryCallHoldStore(), wallNow: () => 0, changed() {} }).summary().source, source,
    "a restarted daemon's queue starts a new source, so a reader never compares its revisions with the old ones");
  held.callStarted();
  const since = now();
  advance(3 * 60_000);
  held.hold(line("Granite", "Phase 1 is merged. Phase 2 can start.", "done"));
  advance(5 * 60_000);
  held.hold(line("Atlas", "Should a retro run on killed sessions?", "needs-you"));
  const during = held.list();
  assert.equal(during.summary.active, true);
  assert.equal(during.summary.since, since);
  assert.equal(during.summary.unread, 2);
  assert.deepEqual(during.lines.map(entry => [entry.name, entry.kind, entry.readAt]), [["Granite", "done", null], ["Atlas", "needs-you", null]]);
  assert.equal(during.lines[0]!.estimatedMs, estimatedSpeechMs("Phase 1 is merged. Phase 2 can start."));
  assert.ok(during.lines[0]!.heldAt < during.lines[1]!.heldAt);

  held.callEnded();
  const ended = held.list();
  assert.equal(ended.summary.active, false);
  assert.equal(ended.summary.since, null);
  assert.deepEqual(ended.lines, during.lines, "nothing plays or leaves when the call ends");
  assert.ok(ended.summary.revision > during.summary.revision);
});

test("Play all plays every unread line oldest first, each finished line leaves the count, and a stop keeps the rest", () => {
  const { held, playback } = queue();
  held.callStarted();
  for (const [name, text] of [["Granite", "One."], ["Ember", "Two."], ["Raven", "Three."]]) held.hold(line(name!, text!));
  held.callEnded();

  assert.equal(held.play(), null);
  assert.deepEqual(playback.played.map(entry => entry.name), ["Granite"]);
  assert.equal(held.summary().playing, playback.played[0]!.id);
  playback.end("finished");
  assert.deepEqual(playback.played.map(entry => entry.name), ["Granite", "Ember"], "the next line starts after the first ends");
  assert.equal(held.summary().unread, 2);
  playback.end("stopped");
  assert.equal(playback.played.length, 2, "a line that did not finish ends the sequence");
  assert.deepEqual(held.list().lines.map(entry => entry.readAt !== null), [true, false, false]);
  assert.equal(held.summary().playing, null);
  assert.equal(held.summary().playError, null, "a stop is not an error");

  // One line by itself: a read line can be heard again.
  const granite = held.list().lines[0]!;
  assert.equal(held.play([granite.id]), null);
  assert.equal(playback.played.at(-1)!.id, granite.id);
  playback.end("failed");
  assert.equal(held.summary().playError, "The reply did not finish playing. Try again.");
  assert.equal(held.play([granite.id]), null);
  assert.equal(held.summary().playError, null, "the next Play clears the error");
  held.stopPlayback();
  assert.equal(playback.stops, 1);
  playback.end("stopped");
  assert.equal(held.summary().playing, null);
});

test("a refused play reports why and starts nothing; there is nothing to play once every line is read", () => {
  const { held } = queue({ refuse: "Wait for the call to end." });
  held.callStarted();
  held.hold(line("Granite", "One."));
  assert.equal(held.play(), "Wait for the call to end.");
  assert.equal(held.summary().playError, "Wait for the call to end.");
  assert.equal(held.summary().playing, null);
  held.markRead();
  assert.equal(held.summary().unread, 0);
  assert.equal(held.summary().playError, null);
  assert.equal(held.play(), "Nothing is waiting to play.");
  assert.equal(held.play(["00000000-0000-4000-8000-000000000000"]), "That reply is no longer held.");
});

test("Mark read keeps lines listed out of the count, Clear all empties the list, and the next call drops what was read", () => {
  const { held } = queue();
  held.callStarted();
  held.hold(line("Granite", "One."));
  held.hold(line("Ember", "Two."));
  held.callEnded();
  const [first] = held.list().lines;
  held.markRead([first!.id]);
  assert.deepEqual([held.summary().unread, held.summary().total], [1, 2]);

  held.callStarted();
  assert.deepEqual(held.list().lines.map(entry => entry.name), ["Ember"], "a read line belonged to the last call");
  held.hold(line("Raven", "Three."));
  held.markRead();
  assert.deepEqual([held.summary().unread, held.summary().total], [0, 2]);
  held.clear();
  assert.deepEqual([held.summary().unread, held.summary().total, held.summary().dropped], [0, 0, 0]);
});

test(`the list keeps the newest ${CALL_HOLD_LIMIT}: read lines go first, then the oldest unread line, which is counted`, () => {
  const { held, store } = queue();
  held.callStarted();
  for (let n = 0; n < CALL_HOLD_LIMIT; n++) held.hold(line("Agent", `Line ${n}.`));
  held.markRead([held.list().lines[10]!.id]);
  held.hold(line("Agent", "Line 50."));
  let lines = held.list().lines;
  assert.equal(lines.length, CALL_HOLD_LIMIT);
  assert.ok(!lines.some(entry => entry.text === "Line 10."), "the read line made room");
  assert.equal(held.summary().dropped, 0);
  held.hold(line("Agent", "Line 51."));
  held.hold(line("Agent", "Line 52."));
  lines = held.list().lines;
  assert.equal(lines.length, CALL_HOLD_LIMIT);
  assert.deepEqual(lines.slice(0, 2).map(entry => entry.text), ["Line 2.", "Line 3."], "the oldest unread lines were dropped");
  assert.equal(lines.at(-1)!.text, "Line 52.");
  assert.equal(held.summary().dropped, 2);
  assert.equal(store.snapshot().dropped, 2);
  assert.equal(store.snapshot().lines.length, CALL_HOLD_LIMIT, "the store keeps exactly what the list shows");
});

test("the database keeps the spoken answer budget with the held words across a restart", () => {
  const first = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => 1_000, changed() {} });
  first.callStarted();
  first.hold({ ...line("Finch", "First. Second. Third."), level: "detailed" });
  first.hold({ ...line("Atlas", "One. Two. Three. Four. Five. Six."), level: "extended" });
  const restarted = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => 2_000, changed() {} });
  assert.deepEqual(restarted.list().lines, first.list().lines);
});

test("the database keeps held lines, read marks and the dropped count across a restart", () => {
  const first = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => 1_000, changed() {} });
  first.callStarted();
  const granite = first.hold(line("Granite", "Phase 1 is merged.", "done"));
  first.hold(line("Atlas", "Should a retro run?", "needs-you"));
  first.markRead([granite.id]);
  const restarted = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => 2_000, changed() {} });
  const list = restarted.list();
  assert.deepEqual(list.lines.map(entry => [entry.name, entry.kind, entry.text, entry.readAt]),
    [["Granite", "done", "Phase 1 is merged.", 1_000], ["Atlas", "needs-you", "Should a retro run?", null]]);
  assert.equal(list.summary.unread, 1);
  assert.equal(list.summary.active, false, "a restart does not invent a call: the shell's next report says");

  // Lines held in the same millisecond come back in the order they were held, whatever their ids.
  openDb().exec("DELETE FROM voice_call_holds");
  const sameInstant = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => 1_500, changed() {} });
  const names = Array.from({ length: 12 }, (_, n) => `Agent ${n}`);
  for (const name of names) sameInstant.hold(line(name, "Same instant."));
  assert.deepEqual(new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => 1_600, changed() {} }).list().lines
    .map(entry => entry.name), names);

  openDb().exec("DELETE FROM voice_call_holds");
  const dropping = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => 3_000, changed() {} });
  for (let n = 0; n <= CALL_HOLD_LIMIT; n++) dropping.hold(line("Agent", `Line ${n}.`));
  assert.equal(new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => 4_000, changed() {} }).summary().dropped, 1);
  dropping.clear();
  const cleared = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => 5_000, changed() {} }).summary();
  assert.deepEqual([cleared.total, cleared.dropped], [0, 0]);
});

test("a store that could not be read is still purged, and the purge retries until the delete succeeds", t => {
  t.mock.method(console, "warn", () => {});
  let cleared = 0;
  let failDelete = true;
  const store = { ...memoryCallHoldStore(), load() { throw new Error("disk"); },
    clear() { if (failDelete) throw new Error("disk"); cleared++; } };
  const held = new CallHoldQueue({ store, wallNow: () => 1, changed() {} });
  assert.equal(held.summary().total, 0, "nothing could be read, so nothing is shown");
  held.discardIfAny();
  assert.equal(cleared, 0, "the delete failed, so the words may remain");
  failDelete = false;
  held.discardIfAny();
  assert.equal(cleared, 1, "the stored words are deleted although they could never be read");
  held.discardIfAny();
  assert.equal(cleared, 1, "once deleted, an empty list is left alone");
});

test("an unreadable store leaves an empty list instead of failing the voice state", t => {
  t.mock.method(console, "warn", () => {});
  const broken = { ...memoryCallHoldStore(), load() { throw new Error("disk"); }, insert() { throw new Error("disk"); } };
  const held = new CallHoldQueue({ store: broken, wallNow: () => 1, changed() {} });
  assert.equal(held.summary().total, 0);
  held.hold(line("Granite", "Still shown."));
  assert.equal(held.summary().unread, 1, "a line that could not be saved is still shown until restart");
});
