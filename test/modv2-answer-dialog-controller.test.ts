import assert from "node:assert/strict";
import test from "node:test";
import type { DaemonResult } from "../src/mod/client.ts";
import type { HomeDispatchInbox, HomeDispatchInboxItem, HomeDispatchReceipt } from "../src/shared/home-dispatch.ts";
import { TYPING_IDLE_MS, createAnswerDialog, type AnswerDialogDeps } from "../src/modv2/hooks/answer-dialog-controller.ts";
import { DIRECT_ANSWERS_OFF, NOTHING_WAITING, RECOMMENDED_SUFFIX, moreLabel, settledLine } from "../src/modv2/hooks/answer-dialog-model.ts";
import { HOME_DISPATCH_ALREADY_SETTLED } from "../src/shared/home-dispatch-inbox.ts";
import { EMPTY_QUEUE, offerAll, offerFresh, takeNext } from "../src/modv2/hooks/answer-dialog-queue.ts";
import type { InboxAnswerRequest } from "../src/modv2/hooks/inbox-controller.ts";
import { inbox, item } from "./helpers/modv2-inbox-fixtures.ts";

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

function waiting(reviewId: string, changedAt: number, pending: Partial<NonNullable<HomeDispatchInboxItem["pending"]>> = {}): HomeDispatchInboxItem {
  return item({
    taskId: `t-${reviewId}`,
    title: `task ${reviewId}`,
    state: "waiting",
    changedAt,
    pending: { reviewId, kind: "question", question: `Question ${reviewId}?`, options: ["Keep", "Delete"], allowsText: true, dashboardOnly: false, ...pending },
  });
}

function inboxOf(items: HomeDispatchInboxItem[], flags: { answerDialog?: boolean; directAnswers?: boolean } = { answerDialog: true, directAnswers: true }): HomeDispatchInbox {
  return { ...inbox(items, items.map((it) => it.taskId)), ...flags };
}

interface Asked { question: string; options: string[]; header: string; multiSelect?: true }

/**
 * A fake dialog the test answers: each `ask` waits until the test calls `reply` (or `dismiss`), so a
 * test sees exactly what was open and in what order. A fake clock fires timers on `tick`.
 */
function harness(overrides: Partial<AnswerDialogDeps> = {}) {
  const asked: Asked[] = [];
  const pending: { resolve: (answer: string) => void; reject: (error: Error) => void }[] = [];
  const sent: InboxAnswerRequest[] = [];
  const notices: string[] = [];
  const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  let draft = "";
  let receipt: (request: InboxAnswerRequest) => DaemonResult<HomeDispatchReceipt> = (request) => ({
    kind: "ok",
    value: { reviewId: request.reviewId, taskId: request.taskId, sent: "option" in request && request.option ? request.option : "text" in request && request.text ? request.text : "options" in request ? (request.options ?? []).join(", ") : "", at: 1 },
  });
  const deps: AnswerDialogDeps = {
    ask: (question, options) => {
      asked.push({ question, ...options });
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
    answer: async (request) => {
      sent.push(request);
      return receipt(request);
    },
    notify: (text) => notices.push(text),
    draft: async () => draft,
    after: (ms, fn) => {
      const timer = { ms, fn, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
    log: () => undefined,
    ...overrides,
  };
  const dialog = createAnswerDialog(deps);
  return {
    dialog,
    asked,
    sent,
    notices,
    setDraft: (text: string) => { draft = text; },
    refuse: (fn: typeof receipt) => { receipt = fn; },
    open: () => pending.length,
    reply: async (answer: string) => {
      const next = pending.shift();
      assert.ok(next, "a dialog is open");
      next.resolve(answer);
      await settle();
    },
    dismiss: async () => {
      const next = pending.shift();
      assert.ok(next, "a dialog is open");
      next.reject(new Error("no answer (dismissed)"));
      await settle();
    },
    tick: async () => {
      for (const timer of timers.splice(0)) if (!timer.cancelled) timer.fn();
      await settle();
    },
  };
}

test("the queue: the first read seeds, a new request joins once, oldest first; the command adds dismissed ones", () => {
  let queue = offerFresh(EMPTY_QUEUE, ["a"]);
  assert.deepEqual(queue.waiting, [], "the first read opens nothing");
  queue = offerFresh(queue, ["a", "b", "c"]);
  assert.deepEqual(queue.waiting.map((entry) => entry.reviewId), ["b", "c"]);
  assert.equal(offerFresh(queue, ["a", "b", "c"]), queue, "the same read again adds nothing");
  const taken = takeNext(queue, (id) => id !== "b");
  assert.equal(taken.next?.reviewId, "c", "one answered elsewhere is skipped");
  assert.deepEqual(taken.queue.waiting, []);
  const all = offerAll(taken.queue, ["a", "b", "c"], "c");
  assert.deepEqual(all.waiting.map((entry) => `${entry.reviewId}:${entry.by}`), ["a:command", "b:command"], "the open one is not queued again");
});

test("a new question opens one dialog, and the same reviewId never opens twice", async () => {
  const h = harness();
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("r1", 1)]));
  await settle();
  assert.equal(h.asked.length, 1);
  assert.equal(h.asked[0]!.question, "task r1\n\nQuestion r1?");
  assert.deepEqual(h.asked[0]!.options, ["Keep", "Delete"]);
  h.dialog.read(inboxOf([waiting("r1", 1)]));
  await settle();
  assert.equal(h.asked.length, 1, "a second read does not open a second dialog");
  await h.reply("Keep");
  assert.deepEqual(h.sent, [{ action: "answer", taskId: "t-r1", reviewId: "r1", option: "Keep" }]);
  assert.deepEqual(h.notices, ["Sent to task r1: Keep"]);
  h.dialog.read(inboxOf([waiting("r1", 1)]));
  await settle();
  assert.equal(h.asked.length, 1, "an answered question still waiting in a stale read is not asked again");
});

test("questions already waiting at the first read do not open by themselves", async () => {
  const h = harness();
  h.dialog.read(inboxOf([waiting("r1", 1)]));
  await settle();
  assert.equal(h.asked.length, 0);
});

test("several waiting open one at a time, oldest first", async () => {
  const h = harness();
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("late", 20), waiting("early", 10)]));
  await settle();
  assert.equal(h.open(), 1, "never a second dialog while one is open");
  assert.match(h.asked[0]!.question, /early/);
  h.dialog.read(inboxOf([waiting("late", 20), waiting("early", 10), waiting("later", 30)]));
  await settle();
  assert.equal(h.open(), 1);
  await h.reply("Keep");
  assert.match(h.asked[1]!.question, /task late/);
  await h.reply("Delete");
  assert.match(h.asked[2]!.question, /task later/);
});

test("a dismissed question sends nothing and does not reopen by itself; the command reopens it", async () => {
  const h = harness();
  h.dialog.read(inboxOf([]));
  const listed = inboxOf([waiting("r1", 1)]);
  h.dialog.read(listed);
  await settle();
  await h.dismiss();
  assert.deepEqual(h.sent, []);
  h.dialog.read(listed);
  await settle();
  assert.equal(h.asked.length, 1);
  assert.equal(h.dialog.openAll(), "Opening 1 question.");
  await settle();
  assert.equal(h.asked.length, 2);
  await h.reply("Delete");
  assert.deepEqual(h.sent, [{ action: "answer", taskId: "t-r1", reviewId: "r1", option: "Delete" }]);
});

test("dismissing mid-paging sends nothing, and the command starts the question again from page one", async () => {
  const h = harness();
  h.dialog.read(inboxOf([]));
  const options = Array.from({ length: 7 }, (_, i) => `Option ${i + 1}`);
  h.dialog.read(inboxOf([waiting("r1", 1, { options })]));
  await settle();
  await h.reply(moreLabel(4));
  assert.deepEqual(h.asked[1]!.options, ["Option 4", "Option 5", "Option 6", "Option 7"]);
  await h.dismiss();
  assert.deepEqual(h.sent, []);
  h.dialog.openAll();
  await settle();
  assert.deepEqual(h.asked[2]!.options, ["Option 1", "Option 2", "Option 3", moreLabel(4)]);
});

test("recommended first, its suffix stripped on send; multi select sends every pick across pages", async () => {
  const h = harness();
  h.dialog.read(inboxOf([]));
  const options = Array.from({ length: 5 }, (_, i) => `Option ${i + 1}`);
  h.dialog.read(inboxOf([
    waiting("single", 1, { options: ["Keep", "Delete"], recommended: "Delete" }),
    waiting("multi", 2, { options, multiSelect: true, dashboardOnly: true }),
  ]));
  await settle();
  assert.deepEqual(h.asked[0]!.options, [`Delete${RECOMMENDED_SUFFIX}`, "Keep"]);
  await h.reply(`Delete${RECOMMENDED_SUFFIX}`);
  assert.deepEqual(h.sent[0], { action: "answer", taskId: "t-single", reviewId: "single", option: "Delete" });
  assert.equal(h.asked[1]!.multiSelect, true);
  await h.reply(`Option 2, ${moreLabel(2)}`);
  await h.reply("Option 4, Option 5");
  assert.deepEqual(h.sent[1], { action: "answer", taskId: "t-multi", reviewId: "multi", options: ["Option 2", "Option 4", "Option 5"] });
});

test("text typed under Other is sent, and a free-text question is answered in words", async () => {
  const h = harness();
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("opt", 1), waiting("free", 2, { options: undefined })]));
  await settle();
  await h.reply("archive it");
  await h.reply("ship on Friday");
  assert.deepEqual(h.sent, [
    { action: "answer", taskId: "t-opt", reviewId: "opt", text: "archive it" },
    { action: "answer", taskId: "t-free", reviewId: "free", text: "ship on Friday" },
  ]);
});

test("a refusal says why in one line and leaves the question in the inbox", async () => {
  const h = harness();
  h.refuse(() => ({ kind: "error", status: 409, message: "the review belongs to a different task than the one shown" }));
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("r1", 1)]));
  await settle();
  await h.reply("Keep");
  assert.deepEqual(h.notices, ["the review belongs to a different task than the one shown Nothing was sent."]);
});

test("a question another session answered first reads as answered elsewhere, not as the daemon's refusal", async () => {
  const h = harness();
  // The second of two home sessions with the same dialog open: its poll still lists the question.
  h.refuse(() => ({ kind: "error", status: 409, message: HOME_DISPATCH_ALREADY_SETTLED }));
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("r1", 1)]));
  await settle();
  await h.reply("Keep");
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.notices, [settledLine("task r1")]);
  assert.match(h.notices[0]!, /^Already answered elsewhere/);
});

test("a question settled while its dialog is open sends nothing, on a pick or on paging on", async () => {
  const h = harness();
  h.dialog.read(inboxOf([]));
  const options = Array.from({ length: 5 }, (_, i) => `Option ${i + 1}`);
  h.dialog.read(inboxOf([waiting("pick", 1), waiting("paged", 2, { options })]));
  await settle();
  // Answered in the dashboard while the first dialog was open: the next read no longer lists it.
  h.dialog.read(inboxOf([waiting("paged", 2, { options })]));
  await h.reply("Keep");
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.notices, [settledLine("task pick")]);
  // The paged one opens next; settled while its first page is open, its second page never opens.
  assert.equal(h.asked.length, 2);
  h.dialog.read(inboxOf([]));
  await h.reply(moreLabel(2));
  assert.equal(h.asked.length, 2);
  assert.equal(h.open(), 0);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.notices, [settledLine("task pick"), settledLine("task paged")]);
});

test("a pick made after the session moved on is still sent; paging on after it is not", async () => {
  const h = harness();
  h.dialog.read(inboxOf([]));
  const options = Array.from({ length: 5 }, (_, i) => `Option ${i + 1}`);
  h.dialog.read(inboxOf([waiting("r1", 1), waiting("r2", 2, { options })]));
  await settle();
  // A `/clear`, a `/resume` or a reload stops the controller while the dialog is open.
  h.dialog.stop();
  await h.reply("Delete");
  assert.deepEqual(h.sent, [{ action: "answer", taskId: "t-r1", reviewId: "r1", option: "Delete" }]);
  assert.deepEqual(h.notices, ["Sent to task r1: Delete"]);
  assert.equal(h.asked.length, 1, "nothing else opens once stopped");

  const paged = harness();
  paged.dialog.read(inboxOf([]));
  paged.dialog.read(inboxOf([waiting("r2", 2, { options })]));
  await settle();
  paged.dialog.stop();
  await paged.reply(moreLabel(2));
  assert.equal(paged.asked.length, 1, "the next page does not open");
  assert.deepEqual(paged.sent, []);
});

test("plans, diffs and dashboard-only items get a one-line notice with the link instead of a dialog", async () => {
  const h = harness();
  h.dialog.setFlags({ dashboardUrl: "http://127.0.0.1:7317/" });
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("plan", 1, { kind: "plan", link: "/?plan=p&revision=1", options: undefined })]));
  await settle();
  assert.equal(h.asked.length, 0);
  assert.deepEqual(h.notices, ['"task plan" needs you in the dashboard: http://127.0.0.1:7317/?plan=p&revision=1']);
});

test("the command with nothing waiting says so, and before any read says it has not read yet", async () => {
  const h = harness();
  assert.match(h.dialog.openAll(), /has not answered yet/);
  h.dialog.read(inboxOf([]));
  assert.equal(h.dialog.openAll(), NOTHING_WAITING);
});

test("with the preview off nothing opens", async () => {
  const h = harness();
  h.dialog.read(inboxOf([], { answerDialog: false, directAnswers: true }));
  h.dialog.read(inboxOf([waiting("r1", 1)], { answerDialog: false, directAnswers: true }));
  await settle();
  assert.equal(h.asked.length, 0);
  assert.equal(h.dialog.enabled(), false);
});

test("with Direct decision answers off nothing opens by itself, said once; the command still opens", async () => {
  const h = harness();
  const off = { answerDialog: true, directAnswers: false };
  h.dialog.read(inboxOf([], off));
  h.dialog.read(inboxOf([waiting("r1", 1)], off));
  h.dialog.read(inboxOf([waiting("r1", 1), waiting("r2", 2)], off));
  await settle();
  assert.equal(h.asked.length, 0);
  assert.deepEqual(h.notices, [DIRECT_ANSWERS_OFF]);
  // Turning it on later does not open the ones already held.
  h.dialog.read(inboxOf([waiting("r1", 1), waiting("r2", 2)]));
  await settle();
  assert.equal(h.asked.length, 0);
  h.dialog.openAll();
  await settle();
  assert.equal(h.asked.length, 1);
});

test("a question waits while the person is typing, and the command does not", async () => {
  const h = harness();
  h.setDraft("half a th");
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("r1", 1)]));
  await settle();
  assert.equal(h.asked.length, 0, "held while a draft is in the prompt");
  h.setDraft("half a thought");
  await h.tick();
  assert.equal(h.asked.length, 0, "the draft changed within the idle time");
  await h.tick();
  assert.equal(h.asked.length, 1, "the draft stayed the same for the idle time");
  assert.ok(TYPING_IDLE_MS > 0);
  await h.dismiss();
  h.dialog.openAll();
  await settle();
  assert.equal(h.asked.length, 2, "the command opens at once");
});

test("an edit made and undone inside the wait still holds the question", async () => {
  const h = harness();
  h.setDraft("draft");
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("r1", 1)]));
  await settle();
  // A key typed and deleted again: the draft reads the same at both ends of the wait.
  h.dialog.typed();
  await h.tick();
  assert.equal(h.asked.length, 0, "an edit inside the wait is typing");
  await h.tick();
  assert.equal(h.asked.length, 1, "a wait with no edit opens it");
});

test("Direct decision answers turned off while a question waits on typing keeps it closed", async () => {
  const h = harness();
  h.setDraft("draft");
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("r1", 1), waiting("r2", 2)]));
  await settle();
  h.dialog.read(inboxOf([waiting("r1", 1), waiting("r2", 2)], { answerDialog: true, directAnswers: false }));
  await h.tick();
  await h.tick();
  assert.equal(h.asked.length, 0, "neither the waiting one nor the next opens by itself");
  h.dialog.openAll();
  await settle();
  assert.equal(h.asked.length, 1, "the command still opens them");
});

test("the command run while a question waits on typing opens it once, at once", async () => {
  const h = harness();
  h.setDraft("draft");
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("r1", 1)]));
  await settle();
  assert.equal(h.asked.length, 0);
  assert.equal(h.dialog.openAll(), "Opening 1 question.");
  await settle();
  assert.equal(h.asked.length, 1, "it opens without waiting out the typing");
  await h.dismiss();
  await h.tick();
  assert.equal(h.asked.length, 1, "one command, one presentation");
});
