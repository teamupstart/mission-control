import assert from "node:assert/strict";
import test from "node:test";
import type { InboxState } from "../src/shared/home-dispatch.ts";
import { noticeText, noticesBetween, snapshotOf } from "../src/modv2/hooks/notices.ts";

type Row = [id: string, title: string, state: InboxState];
const inbox = (...rows: Row[]) => ({ items: rows.map(([taskId, title, state], changedAt) => ({ taskId, title, state, changedAt })) });
const before = (...rows: Row[]) => snapshotOf(inbox(...rows));

test("nothing is announced without a previous poll to compare with", () => {
  assert.deepEqual(noticesBetween(null, inbox(["a", "Ship it", "waiting"], ["b", "Scout it", "running"])), []);
});

test("a task that begins waiting needs you, whether it is new or was running", () => {
  assert.deepEqual(noticesBetween(before(["a", "Ship it", "running"]), inbox(["a", "Ship it", "waiting"], ["b", "Ask me", "waiting"])), [
    { kind: "needsYou", titles: ["Ship it", "Ask me"] },
  ]);
});

test("a task that begins running started, from nothing or from the backlog, but not after an answer", () => {
  const was = before(["a", "Queued one", "queued"], ["b", "Shelved one", "shelved"], ["c", "Answered one", "waiting"]);
  assert.deepEqual(
    noticesBetween(was, inbox(["a", "Queued one", "running"], ["b", "Shelved one", "running"], ["c", "Answered one", "running"], ["d", "Brand new", "running"])),
    [{ kind: "started", titles: ["Queued one", "Shelved one", "Brand new"] }],
  );
});

test("a task newly in the backlog is added, but one that only changed state into it is not", () => {
  const was = before(["a", "Running one", "running"]);
  assert.deepEqual(noticesBetween(was, inbox(["a", "Running one", "queued"], ["b", "New idea", "queued"], ["c", "Shelved idea", "shelved"])), [
    { kind: "backlog", titles: ["New idea", "Shelved idea"] },
  ]);
});

test("an unchanged inbox, and tasks that finish or fail, announce nothing", () => {
  const was = before(["a", "A", "running"], ["b", "B", "waiting"]);
  assert.deepEqual(noticesBetween(was, inbox(["a", "A", "ready"], ["b", "B", "waiting"], ["c", "C", "failed"])), []);
});

test("a needs-you notice comes before the others", () => {
  const notices = noticesBetween(before(), inbox(["a", "Idea", "queued"], ["b", "Go", "running"], ["c", "Ask", "waiting"]));
  assert.deepEqual(notices.map((n) => n.kind), ["needsYou", "started", "backlog"]);
});

test("a toast names one task and counts several, and cuts a long title", () => {
  assert.equal(noticeText({ kind: "needsYou", titles: ["Fix login"] }), "Needs you: Fix login");
  assert.equal(noticeText({ kind: "started", titles: ["Fix login"] }), "Started: Fix login");
  assert.equal(noticeText({ kind: "backlog", titles: ["Fix login"] }), "Added to backlog: Fix login");
  assert.equal(noticeText({ kind: "needsYou", titles: ["a", "b"] }), "2 tasks need you");
  assert.equal(noticeText({ kind: "started", titles: ["a", "b", "c"] }), "3 tasks started");
  assert.equal(noticeText({ kind: "backlog", titles: ["a", "b"] }), "2 tasks added to the backlog");
  const long = noticeText({ kind: "started", titles: ["x".repeat(80)] });
  assert.ok(long.endsWith("…") && long.length < 80);
});
