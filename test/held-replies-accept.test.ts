import assert from "node:assert/strict";
import test from "node:test";
import { acceptHeldList } from "../src/web/lib/held-replies.ts";
import type { CallHoldList } from "../src/shared/voice-call-holds.ts";

// The held list panel's rule for which list to show when a read or an action's answer arrives.

const list = (source: string, revision: number, text = `rev ${revision}`): CallHoldList => ({
  summary: { active: false, since: null, unread: 1, total: 1, dropped: 0, playing: null, playError: null, revision, source },
  lines: [{ id: "00000000-0000-4000-8000-000000000001", heldAt: 1, speaker: "session:s", name: "Steve", voiceId: "supertonic-3/F1",
    kind: "reply", text, estimatedMs: 1000, readAt: null }],
});

test("within the live daemon, a newer list wins and a late older one is ignored", () => {
  const shown = list("live", 5);
  assert.equal(acceptHeldList(shown, list("live", 3), "live"), shown);
  assert.deepEqual(acceptHeldList(shown, list("live", 6), "live"), list("live", 6));
  assert.deepEqual(acceptHeldList(null, list("live", 0), "live"), list("live", 0));
});

test("after a restart the new daemon's list replaces the old one although its revision is lower", () => {
  assert.deepEqual(acceptHeldList(list("retired", 40), list("live", 1), "live"), list("live", 1));
});

test("a late answer from a retired daemon never replaces the live daemon's list, even with nothing shown", () => {
  const shown = list("live", 1);
  assert.equal(acceptHeldList(shown, list("retired", 41, "stale rows"), "live"), shown);
  assert.equal(acceptHeldList(null, list("retired", 41), "live"), null);
});

test("before the voice state names a source, the first list is shown and ordering still applies", () => {
  assert.deepEqual(acceptHeldList(null, list("a", 2), undefined), list("a", 2));
  const shown = list("a", 4);
  assert.equal(acceptHeldList(shown, list("a", 3), undefined), shown);
});
