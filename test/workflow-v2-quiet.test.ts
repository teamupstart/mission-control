import assert from "node:assert/strict";
import { test } from "node:test";
import type { Session } from "../src/shared/types.ts";
import { continueAt } from "../src/server/workflows-v2/continue.ts";
import { quiet, type QuietFacts } from "../src/server/workflows-v2/quiet.ts";

// When a session counts as having stopped on its own. One test for each reason it doesn't.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = 10 * HOUR;

const session = (over: Partial<Session> = {}): Session => ({
  id: "s", name: "Nova", state: "idle", instrumented: true, stateConfirmed: true, firstSeen: 0, lastActivity: NOW - 3 * MINUTE,
  pause: null, blocker: null, awaiting: null, pendingTurns: [], queue: null, ...over,
} as unknown as Session);
const facts = (over: Partial<QuietFacts> = {}, about: Partial<Session> = {}): QuietFacts => ({
  now: NOW, session: session(about), goneUntil: null, question: false, seen: true, ended: true, failure: null, operatorAt: null,
  ownAt: null, own: null, work: true, ...over,
});
/** What it waits for, and for how long from now. */
const waits = (over: Partial<QuietFacts> = {}, about: Partial<Session> = {}): [string, number | null] => {
  const verdict = quiet(facts(over, about));
  return verdict.quiet ? ["quiet", null] : [verdict.for, verdict.until === null ? null : verdict.until - NOW];
};

test("a session that stopped two minutes ago with something to review is quiet", () => {
  assert.deepEqual(quiet(facts()), { quiet: true });
  assert.deepEqual(waits({}, { lastActivity: NOW - 2 * MINUTE }), ["quiet", null]);
});

test("not while it is gone, and it says until when the run waits for it", () => {
  assert.deepEqual(waits({ session: null, goneUntil: NOW + HOUR }), ["no_session", HOUR]);
});

test("not while it works, or has only just stopped", () => {
  assert.deepEqual(waits({}, { state: "working" }), ["session_work", null]);
  assert.deepEqual(waits({}, { lastActivity: NOW - MINUTE }), ["session_work", MINUTE]);
});

test("not for ten minutes after you wrote to it or pressed Stop", () => {
  assert.deepEqual(waits({ operatorAt: NOW - 4 * MINUTE }), ["session_work", 7 * MINUTE], "counted from when it stopped");
  assert.deepEqual(waits({ operatorAt: NOW - 11 * MINUTE }, { lastActivity: NOW - 11 * MINUTE }), ["quiet", null]);
  assert.deepEqual(waits({ operatorAt: NOW - 9 * MINUTE, ownAt: NOW - 5 * MINUTE }), ["quiet", null], "V2 wrote last");
});

test("not while you owe it an answer", () => {
  assert.deepEqual(waits({ question: true }), ["session_question", null]);
  assert.deepEqual(waits({}, { state: "awaiting_input" }), ["session_question", null]);
});

test("not while you paused it", () => {
  assert.deepEqual(waits({}, { pause: { phase: "frozen", stopped: true } as Session["pause"] }), ["session_paused", null]);
});

test("not while it reported a blocker", () => {
  assert.deepEqual(waits({}, { blocker: { what: "a review" } as unknown as Session["blocker"] }), ["session_blocker", null]);
});

test("not during a wait it declared, which ends at its own time", () => {
  const awaiting = { what: "CI", expectedBy: NOW + 5 * MINUTE } as Session["awaiting"];
  assert.deepEqual(waits({}, { awaiting }), ["session_wait", 5 * MINUTE]);
  assert.deepEqual(waits({}, { awaiting: { ...awaiting!, expectedBy: NOW - 1 } }), ["quiet", null]);
});

test("not with queued messages or running sub-agents, for up to an hour", () => {
  const queued = { pendingTurns: [{}] as Session["pendingTurns"] };
  const agents = { subagents: { agents: [{ state: "running" }] } as unknown as Session["subagents"] };
  for (const busy of [queued, agents, { queue: { openCount: 1 } as Session["queue"] }]) {
    assert.deepEqual(waits({}, busy), ["session_work", 57 * MINUTE]);
    assert.deepEqual(waits({}, { ...busy, lastActivity: NOW - HOUR }), ["quiet", null], "nothing moved for an hour, so nothing will");
  }
});

test("not while a message of ours is on its way", () => {
  assert.deepEqual(waits({ own: { nextAt: NOW + 20_000 } }), ["message", 20_000]);
  assert.deepEqual(waits({ ownAt: NOW - MINUTE }), ["session_work", MINUTE], "it has just been told something");
});

test("not after a turn that failed", () => {
  assert.deepEqual(waits({ failure: { kind: "exhausted", nextAt: NOW + HOUR } }), ["failed_turn", HOUR]);
  assert.deepEqual(waits({ failure: { kind: "failed", nextAt: NOW } }), ["failed_turn", 0]);
  assert.deepEqual(waits({ failure: { kind: "context_overflow", nextAt: null } }), ["conversation_too_long", null]);
});

test("never when Mission Control can't see how its turns end", () => {
  assert.deepEqual(waits({ seen: false }), ["session_unseen", null]);
  assert.deepEqual(waits({}, { instrumented: false, stateConfirmed: false }), ["session_unseen", null]);
  assert.deepEqual(waits({ ended: false }, { lastActivity: NOW - MINUTE }), ["session_work", MINUTE], "the transcript may be a moment behind");
  assert.deepEqual(waits({ ended: false }), ["session_unseen", null]);
  const says = (over: Partial<QuietFacts>) => { const verdict = quiet(facts(over)); return verdict.quiet ? "" : verdict.text; };
  assert.match(says({ seen: false }), /can't see how this session's turns end/);
  assert.match(says({ ended: false }), /didn't find the end of this session's last turn/, "it can see them, but not this one");
  assert.deepEqual(waits({}, { instrumented: false, stateConfirmed: true }), ["quiet", null], "its transcript is enough");
});

test("not without something to review, which is looked up only once nothing else is in the way", () => {
  assert.deepEqual(waits({ work: false }), ["session_work", null]);
  const unknown = quiet(facts({ work: null }));
  assert.ok(!unknown.quiet && unknown.look);
  const early = quiet(facts({ work: null }, { lastActivity: NOW - MINUTE }));
  assert.ok(!early.quiet && !early.look);
});

test("a failed turn is continued at the reset, or after a gap that doubles up to six hours", () => {
  const at = 1_000;
  assert.equal(continueAt("exhausted", at, 0, at + HOUR), at + HOUR + MINUTE);
  assert.equal(continueAt("exhausted", at, 0, null), at + MINUTE, "nothing blocks the account any more");
  assert.equal(continueAt("exhausted", at, 2, null), at + 40 * MINUTE, "the reset wasn't the real one");
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 40].map((tries) => (continueAt("failed", at, tries, null)! - at) / MINUTE), [10, 20, 40, 80, 160, 320, 360, 360]);
  assert.equal(continueAt("capacity", at, 0, null), at + 10 * MINUTE);
  assert.equal(continueAt("context_overflow", at, 0, null), null);
});
