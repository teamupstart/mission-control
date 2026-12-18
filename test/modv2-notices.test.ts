import assert from "node:assert/strict";
import test from "node:test";
import type { InboxState } from "../src/shared/home-dispatch.ts";
import { askKeys, freshAsks, noticeText, noticesBetween, snapshotOf } from "../src/modv2/hooks/notices.ts";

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

test("an unchanged inbox, and a task first read already ready or failed, announce nothing", () => {
  const was = before(["a", "A", "running"], ["b", "B", "waiting"]);
  assert.deepEqual(noticesBetween(was, inbox(["a", "A", "running"], ["b", "B", "waiting"], ["c", "C", "failed"], ["d", "D", "ready"])), []);
});

test("a needs-you notice comes before the others", () => {
  const notices = noticesBetween(before(), inbox(["a", "Idea", "queued"], ["b", "Go", "running"], ["c", "Ask", "waiting"]));
  assert.deepEqual(notices.map((n) => n.kind), ["needsYou", "started", "backlog"]);
});

test("a toast names one task and counts several, and cuts a long title", () => {
  assert.equal(noticeText({ kind: "needsYou", titles: ["Fix login"] }), "Needs you: Fix login");
  assert.equal(noticeText({ kind: "started", titles: ["Fix login"] }), "Started: Fix login");
  assert.equal(noticeText({ kind: "backlog", titles: ["Fix login"] }), "Added to backlog: Fix login");
  assert.equal(noticeText({ kind: "needsYou", titles: ["a", "b"] }), "2 requests need you");
  assert.equal(noticeText({ kind: "started", titles: ["a", "b", "c"] }), "3 tasks started");
  assert.equal(noticeText({ kind: "backlog", titles: ["a", "b"] }), "2 tasks added to the backlog");
  const long = noticeText({ kind: "started", titles: ["x".repeat(80)] });
  assert.ok(long.endsWith("…") && long.length < 80);
});

test("a task that becomes ready or fails is announced once, by title, and not on the next poll", () => {
  const first = inbox(["a", "Ship login", "running"], ["b", "Scout logs", "running"]);
  assert.deepEqual(noticesBetween(null, first), []);
  const second = inbox(["a", "Ship login", "ready"], ["b", "Scout logs", "failed"]);
  assert.deepEqual(noticesBetween(snapshotOf(first), second), [
    { kind: "failed", titles: ["Scout logs"] },
    { kind: "ready", titles: ["Ship login"] },
  ]);
  assert.deepEqual(noticesBetween(snapshotOf(second), second), []);
});

test("ready and failed tasks read the session started with are not announced", () => {
  const start = inbox(["a", "Ship login", "ready"], ["b", "Scout logs", "failed"]);
  assert.deepEqual(noticesBetween(null, start), []);
  assert.deepEqual(noticesBetween(snapshotOf(start), start), []);
});

test("ready and failed toasts name the task, or count several", () => {
  assert.equal(noticeText({ kind: "ready", titles: ["Ship login"] }), "Ready to ship: Ship login");
  assert.equal(noticeText({ kind: "failed", titles: ["Scout logs"] }), "Failed: Scout logs");
  assert.equal(noticeText({ kind: "ready", titles: ["a", "b"] }), "2 tasks ready to ship");
  assert.equal(noticeText({ kind: "failed", titles: ["a", "b"] }), "2 tasks failed");
});

test("an ask is fresh once: never on the first read, and not again while it waits", () => {
  const waiting = (reviewId: string) => ({
    items: [{ taskId: "a", title: "Ship login", state: "waiting" as const, changedAt: 1, pending: { reviewId } as never }],
    needsYou: ["a"],
  });
  const first = askKeys(waiting("r1") as never);
  assert.deepEqual(freshAsks(null, first), []);
  assert.deepEqual(freshAsks(first, first), []);
  const replaced = askKeys(waiting("r2") as never);
  assert.deepEqual(freshAsks(first, replaced), ["a:r2"]);
  assert.deepEqual(freshAsks(replaced, replaced), []);
});

test("a question replaced under a task that stayed waiting is announced, and the same question is not", () => {
  const asking = (reviewId: string) => ({ items: [{ taskId: "a", title: "Ship login", state: "waiting" as const, changedAt: 0, pending: { reviewId } as never }] });
  const first = asking("r1");
  assert.deepEqual(noticesBetween(snapshotOf(first), asking("r1")), [], "the same question on the next poll");
  assert.deepEqual(noticesBetween(snapshotOf(first), asking("r2")), [{ kind: "needsYou", titles: ["Ship login"] }], "answered and replaced between two polls");
});

test("a review the last poll already listed is not announced when it becomes the task's pending one", () => {
  const row = (taskId: string, reviewId: string) => ({ taskId, title: taskId, state: "waiting" as const, changedAt: 0, pending: { reviewId } as never });
  // Both reviews were on screen, T showing r1 and a row of its own showing r2.
  const was = snapshotOf({ items: [row("T", "r1"), row("review:r2", "r2")] });
  assert.deepEqual(noticesBetween(was, { items: [row("T", "r2"), row("review:r2", "r2")] }), [], "r2 was already announced");
});

test("the ready toast points a retro worth running at /mission-control-retros, and a retro's own review opens no pane", () => {
  assert.equal(noticeText({ kind: "ready", titles: ["Ship login"], retro: 1 }), "Ready to ship: Ship login · retro worth running: /mission-control-retros");
  assert.equal(noticeText({ kind: "ready", titles: ["a", "b"], retro: 2 }), "2 tasks ready to ship · retro worth running on 2: /mission-control-retros");
  const retroReview = { reviewId: "rv", kind: "plan-decisions" as const, question: "Retro", allowsText: false, dashboardOnly: true, decisions: 2, retroReview: true as const };
  const keys = askKeys({
    items: [
      { taskId: "r", title: "Retro", kind: "ship", state: "waiting", origin: "dashboard", changedAt: 1, canMessage: true, agent: "claude", runtime: "sdk", pending: retroReview },
      { taskId: "q", title: "Ask", kind: "ship", state: "waiting", origin: "dashboard", changedAt: 1, canMessage: true, agent: "claude", runtime: "sdk" },
    ],
    needsYou: ["r", "q"],
  });
  assert.deepEqual([...keys], ["q:waiting"]);
});

test("a retro's memory review in the Needs you toast points at /mission-control-retros", () => {
  const row = (taskId: string, retroReview: boolean) => ({
    taskId, title: taskId, state: "waiting" as const, changedAt: 1,
    pending: { reviewId: `rv-${taskId}`, kind: "plan-decisions", allowsText: false, dashboardOnly: true, ...(retroReview ? { retroReview: true as const } : {}) } as never,
  });
  const was = snapshotOf({ items: [] });
  const only = noticesBetween(was, { items: [row("Retro one", true)] });
  assert.deepEqual(only, [{ kind: "needsYou", titles: ["Retro one"], retroReview: 1 }]);
  assert.equal(noticeText(only[0]!), "Needs you: Retro one · retro review: /mission-control-retros");
  const mixed = noticesBetween(was, { items: [row("Retro one", true), row("Ask", false)] });
  assert.equal(noticeText(mixed[0]!), "2 requests need you · 1 of them retro review: /mission-control-retros");
  const plainAsk = noticesBetween(was, { items: [row("Ask", false)] });
  assert.equal(plainAsk[0]?.retroReview, undefined);
  assert.equal(noticeText(plainAsk[0]!), "Needs you: Ask", "any other request is worded as before");
});
