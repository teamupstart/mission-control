import assert from "node:assert/strict";
import test from "node:test";
import { answerable, approvable, askKey, durationLabel, followedItem, groupInbox, residentActions, tabCount, withoutAnswered } from "../src/modv2/hooks/inbox-model.ts";
import { inbox, item, resident } from "./helpers/modv2-inbox-fixtures.ts";

const ids = (rows: readonly { taskId: string }[]): string[] => rows.map((row) => row.taskId);

test("Needs you keeps the daemon's order and its blocked runs, and those items leave Running", () => {
  const sections = groupInbox(
    inbox(
      [item({ taskId: "a", state: "running" }), item({ taskId: "b", state: "blocked" }), item({ taskId: "c", state: "waiting" })],
      ["c", "b"],
    ),
    [],
  );
  assert.deepEqual(ids(sections.needsYou), ["c", "b"]);
  assert.deepEqual(ids(sections.sessions), ["a"]);
});

test("Running sessions are only running work in a live session, most recently changed first", () => {
  const sections = groupInbox(
    inbox([
      item({ taskId: "old", changedAt: 1 }),
      item({ taskId: "new", changedAt: 9 }),
      // Finished or failed tasks keep their state for days after their sessions are gone.
      item({ taskId: "finished", state: "ready" }),
      item({ taskId: "failed", state: "failed" }),
      // Still marked running, but the registry no longer holds its session.
      item({ taskId: "orphan", runtime: null }),
      item({ taskId: "queued", state: "queued", runtime: null }),
      item({ taskId: "shelved", state: "shelved", runtime: null }),
      item({ taskId: "res", resident: { runId: "r1", name: "Librarian" } }),
    ]),
    [],
  );
  assert.deepEqual(ids(sections.sessions), ["new", "old"]);
  assert.equal(sections.items.length, 8, "every item stays available for a followed session's header");
});

test("The backlog lists unstarted tasks, autopilot on first in queue order, then autopilot off newest first", () => {
  const sections = groupInbox(
    inbox([
      item({ taskId: "off-old", state: "shelved", runtime: null, changedAt: 1 }),
      item({ taskId: "on-second", state: "queued", runtime: null, queuePosition: 2 }),
      item({ taskId: "off-new", state: "shelved", runtime: null, changedAt: 9 }),
      item({ taskId: "on-first", state: "queued", runtime: null, queuePosition: 1 }),
      item({ taskId: "running" }),
      item({ taskId: "res", state: "queued", runtime: null, resident: { runId: "r1", name: "Librarian" } }),
    ]),
    [],
  );
  assert.deepEqual(ids(sections.backlog), ["on-first", "on-second", "off-new", "off-old"]);
  assert.deepEqual(ids(sections.sessions), ["running"], "a backlog task is not a running session");
  assert.equal(tabCount(sections, "backlog"), 4);
});

test("A question on a task whose session is gone is still owed an answer", () => {
  const sections = groupInbox(inbox([item({ taskId: "ask", state: "waiting", runtime: null })], ["ask"]), []);
  assert.deepEqual(ids(sections.needsYou), ["ask"]);
});

test("A resident that needs you is drawn once, in Needs you, and an ended resident not at all", () => {
  const sections = groupInbox(
    inbox([item({ taskId: "ask", state: "waiting", resident: { runId: "r1", name: "Librarian" } })], ["ask"]),
    [resident({ runId: "r1" }), resident({ runId: "r2", needsYou: true }), resident({ runId: "r3" }), resident({ runId: "r4", loopState: "ended" })],
  );
  assert.deepEqual(ids(sections.needsYou), ["ask"]);
  assert.deepEqual(sections.residents.map((r) => r.runId), ["r3"]);
});

test("An id in needsYou with no item is skipped, not drawn as a blank row", () => {
  assert.deepEqual(groupInbox(inbox([], ["ghost"]), []).needsYou, []);
});

test("A followed session is found among every item, with whether it needs the person", () => {
  const sections = groupInbox(inbox([item({ taskId: "a" }), item({ taskId: "b", state: "waiting" }), item({ taskId: "c", state: "ready", runtime: null })], ["b"]), []);
  assert.equal(followedItem(sections, "b")?.needsYou, true);
  assert.equal(followedItem(sections, "c")?.needsYou, false, "a session that left Running is still found");
  assert.equal(followedItem(sections, "gone"), null);
  assert.equal(followedItem(null, "a"), null);
});

test("A duration reads in its leading unit and at most one more", () => {
  assert.equal(durationLabel(30_000), "<1m");
  assert.equal(durationLabel(12 * 60_000), "12m");
  assert.equal(durationLabel(3 * 3_600_000), "3h");
  assert.equal(durationLabel(3 * 3_600_000 + 5 * 60_000), "3h 5m");
  assert.equal(durationLabel(50 * 3_600_000), "2d 2h");
  assert.equal(durationLabel(-5), "<1m", "a clock that ran backwards is not a negative duration");
});

test("Only a question or a resident's request the dashboard does not keep is answered in place", () => {
  const ask = (kind: "question" | "resident-request" | "plan" | "diff", dashboardOnly = false) =>
    item({ taskId: kind, state: "waiting", pending: { reviewId: "r", kind, allowsText: true, dashboardOnly } });
  assert.equal(answerable(ask("question")), true);
  assert.equal(answerable(ask("resident-request")), true);
  assert.equal(answerable(ask("question", true)), false);
  assert.equal(answerable(ask("plan")), false);
  assert.equal(answerable(ask("diff")), false);
  assert.equal(answerable(item({ taskId: "blocked", state: "blocked" })), false);
});

test("An answered ask leaves Needs you and its count, and a revised ask under the same review shows again", () => {
  const first = item({ taskId: "a", state: "waiting", pending: { reviewId: "r", kind: "question", allowsText: true, dashboardOnly: false } });
  const sections = groupInbox(inbox([first, item({ taskId: "b", state: "waiting" })], ["a", "b"]), []);
  const answered = new Set([askKey({ reviewId: "r" })]);
  const hidden = withoutAnswered(sections, answered);
  assert.deepEqual(ids(hidden.needsYou), ["b"]);
  assert.equal(tabCount(hidden, "needs-you"), 1);
  const revised = groupInbox(inbox([{ ...first, pending: { ...first.pending!, revisionHash: "v2" } }], ["a"]), []);
  assert.deepEqual(ids(withoutAnswered(revised, answered).needsYou), ["a"]);
});

test("Only a plan the dashboard does not keep, at a revision it can name, is decided in place", () => {
  const plan = (pending: Partial<NonNullable<Parameters<typeof item>[0]["pending"]>>) =>
    item({ taskId: "p", state: "waiting", pending: { reviewId: "r", kind: "plan", allowsText: false, dashboardOnly: false, revisionHash: "abc", ...pending } });
  assert.equal(approvable(plan({})), true);
  assert.equal(approvable(plan({ dashboardOnly: true })), false);
  assert.equal(approvable(plan({ revisionHash: undefined })), false);
  assert.equal(approvable(plan({ kind: "plan-review" })), false);
  assert.equal(approvable(plan({ kind: "question" })), false);
  assert.equal(answerable(plan({})), false, "a plan is decided, never answered");
});

test("A resident offers only the actions its state allows: Run now unless a turn is under way, Pause or Resume, nothing once ended", () => {
  const offered = (loopState: Parameters<typeof resident>[0]["loopState"], runRequestedAt: number | null = null) => residentActions({ loopState: loopState!, runRequestedAt });
  assert.deepEqual(offered("waiting"), ["run-now", "pause"]);
  assert.deepEqual(offered("working"), ["pause"], "a resident at work is not run again");
  assert.deepEqual(offered("compacting"), ["pause"]);
  assert.deepEqual(offered("paused"), ["run-now", "resume"], "Run now on a paused resident resumes it first, as the daemon does");
  assert.deepEqual(offered("ended"), []);
  assert.deepEqual(offered("waiting", 5), ["pause"], "a run already requested is not requested twice");
  assert.deepEqual(offered("paused", 5), ["resume"]);
});

test("a retro's memory review is the retro band's, so Needs you does not list it and the worker row stays on Running", () => {
  const pending = { reviewId: "rv", kind: "plan-decisions" as const, question: "Retro", allowsText: false, dashboardOnly: true, decisions: 2 };
  const sections = groupInbox(
    inbox(
      [
        item({ taskId: "retro", state: "waiting", pending: { ...pending, retroReview: true } }),
        item({ taskId: "plain", state: "waiting", pending: { ...pending, reviewId: "rv2" } }),
      ],
      ["retro", "plain"],
    ),
    [],
  );
  assert.deepEqual(ids(sections.needsYou), ["plain"], "a multi-decision review that is not a retro's still reads here");
  assert.equal(tabCount(sections, "needs-you"), 1);
  assert.ok(ids(sections.sessions).includes("retro"), "the retro's worker keeps its row on Running");
  assert.equal(ids(sections.sessions).includes("plain"), false, "a task that needs you is listed once, under Needs you");
  // A finished task a retro is offered for no longer keeps a row on Running: the offer is the band's.
  const offered = groupInbox(inbox([item({ taskId: "done", state: "ready", retro: { reasons: ["steered"], because: ["you steered it"] } })]), []);
  assert.deepEqual(ids(offered.sessions), []);
});
