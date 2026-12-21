import assert from "node:assert/strict";
import test from "node:test";
import type { DaemonResult } from "../src/mod/client.ts";
import type { HomeDispatchInbox, HomeDispatchInboxItem, HomeDispatchReceipt } from "../src/shared/home-dispatch.ts";
import { HOME_DISPATCH_ALREADY_SETTLED } from "../src/shared/home-dispatch-inbox.ts";
import { createAnswerDialog, type AnswerDialogDeps } from "../src/modv2/hooks/answer-dialog-controller.ts";
import { HEADLESS_OFF, NOTHING_WAITING, NOT_READ, RECOMMENDED_SUFFIX, moreLabel, settledLine } from "../src/modv2/hooks/answer-dialog-model.ts";
import { EMPTY_QUEUE, lineUp, takeNext } from "../src/modv2/hooks/answer-dialog-queue.ts";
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

const inboxOf = (items: HomeDispatchInboxItem[]): HomeDispatchInbox => inbox(items, items.map((it) => it.taskId));

interface Asked { question: string; options: string[]; header: string; multiSelect?: true }

/**
 * A fake daemon and a fake dialog. The daemon lists `items` (an answered one leaves the list, as it
 * would), and each `ask` waits until the test calls `reply` or `dismiss`, so a test sees exactly
 * what was open and in what order.
 */
function harness(overrides: Partial<AnswerDialogDeps> = {}) {
  const asked: Asked[] = [];
  const pending: { resolve: (answer: string) => void; reject: (error: Error) => void }[] = [];
  const sent: InboxAnswerRequest[] = [];
  const notices: string[] = [];
  const daemon = { items: [] as HomeDispatchInboxItem[], down: false, off: false };
  let receipt: (request: InboxAnswerRequest) => DaemonResult<HomeDispatchReceipt> = (request) => {
    daemon.items = daemon.items.filter((it) => it.pending?.reviewId !== request.reviewId);
    return {
      kind: "ok",
      value: { reviewId: request.reviewId, taskId: request.taskId, sent: "option" in request && request.option ? request.option : "text" in request && request.text ? request.text : "options" in request ? (request.options ?? []).join(", ") : "", at: 1 },
    };
  };
  const deps: AnswerDialogDeps = {
    ask: (question, options) => {
      asked.push({ question, ...options });
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
    inbox: async () => (daemon.off ? { kind: "off" } : daemon.down ? { kind: "down" } : { kind: "ok", value: inboxOf(daemon.items) }),
    answer: async (request) => {
      sent.push(request);
      return receipt(request);
    },
    notify: (text) => notices.push(text),
    log: () => undefined,
    ...overrides,
  };
  const dialog = createAnswerDialog(deps);
  return {
    dialog,
    daemon,
    asked,
    sent,
    notices,
    refuse: (fn: typeof receipt) => { receipt = fn; },
    open: () => pending.length,
    command: async () => {
      const line = await dialog.openAll();
      await settle();
      return line;
    },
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
  };
}

test("the queue: a run lines up what waits, oldest first, less the open one and those already in line", () => {
  let queue = lineUp(EMPTY_QUEUE, ["a", "b"], null);
  assert.deepEqual(queue, ["a", "b"]);
  assert.equal(lineUp(queue, ["a", "b"], null), queue, "a second run adds nothing already in line");
  queue = lineUp(queue, ["a", "b", "c"], "c");
  assert.deepEqual(queue, ["a", "b"], "the open one is not lined up again");
  const taken = takeNext(queue);
  assert.equal(taken.next, "a");
  assert.deepEqual(taken.queue, ["b"]);
  assert.equal(takeNext(EMPTY_QUEUE).next, null);
});

test("a question never opens by itself, from a poll's read or otherwise", async () => {
  const h = harness();
  h.dialog.read(inboxOf([]));
  h.dialog.read(inboxOf([waiting("r1", 1)]));
  await settle();
  assert.equal(h.asked.length, 0);
});

test("the command opens every question waiting, one at a time, oldest first, and sends each answer", async () => {
  const h = harness();
  h.daemon.items = [waiting("late", 20), waiting("early", 10)];
  assert.equal(await h.command(), "Opening 2 questions, oldest first.");
  assert.equal(h.open(), 1, "never a second dialog while one is open");
  assert.equal(h.asked[0]!.question, "task early\n\nQuestion early?");
  assert.deepEqual(h.asked[0]!.options, ["Keep", "Delete"]);
  await h.reply("Keep");
  assert.equal(h.asked.length, 2);
  assert.match(h.asked[1]!.question, /task late/);
  await h.reply("Delete");
  assert.deepEqual(h.sent, [
    { action: "answer", taskId: "t-early", reviewId: "early", option: "Keep" },
    { action: "answer", taskId: "t-late", reviewId: "late", option: "Delete" },
  ]);
  assert.deepEqual(h.notices, ["Sent to task early: Keep", "Sent to task late: Delete"]);
});

test("a dismissed question sends nothing, stays waiting, and the next run opens it from page one", async () => {
  const h = harness();
  h.daemon.items = [waiting("r1", 1, { options: Array.from({ length: 7 }, (_, i) => `Option ${i + 1}`) })];
  await h.command();
  await h.reply(moreLabel(4));
  assert.deepEqual(h.asked[1]!.options, ["Option 4", "Option 5", "Option 6", "Option 7"]);
  await h.dismiss();
  assert.deepEqual(h.sent, []);
  assert.equal(h.asked.length, 2, "nothing opens again by itself");
  assert.equal(await h.command(), "Opening 1 question.");
  assert.deepEqual(h.asked[2]!.options, ["Option 1", "Option 2", "Option 3", moreLabel(4)]);
});

test("running the command again while a dialog is open lines up only what is not already open or in line", async () => {
  const h = harness();
  h.daemon.items = [waiting("r1", 1), waiting("r2", 2)];
  await h.command();
  await h.command();
  await h.reply("Keep");
  await h.reply("Keep");
  assert.equal(h.asked.length, 2);
  assert.equal(h.open(), 0);
});

test("recommended first, its suffix stripped on send; multi select sends every pick across pages", async () => {
  const h = harness();
  const options = Array.from({ length: 5 }, (_, i) => `Option ${i + 1}`);
  h.daemon.items = [waiting("single", 1, { options: ["Keep", "Delete"], recommended: "Delete" }), waiting("multi", 2, { options, multiSelect: true, dashboardOnly: true })];
  await h.command();
  assert.deepEqual(h.asked[0]!.options, [`Delete${RECOMMENDED_SUFFIX}`, "Keep"]);
  await h.reply(`Delete${RECOMMENDED_SUFFIX}`);
  assert.deepEqual(h.sent[0], { action: "answer", taskId: "t-single", reviewId: "single", option: "Delete" });
  assert.equal(h.asked[1]!.multiSelect, true);
  await h.reply(`Option 2, ${moreLabel(2)}`);
  await h.reply("Option 4, Option 5");
  assert.deepEqual(h.sent[1], { action: "answer", taskId: "t-multi", reviewId: "multi", options: ["Option 2", "Option 4", "Option 5"] });
});

test("typed words are sent, for a question with options and for a free-text one", async () => {
  const h = harness();
  h.daemon.items = [waiting("opt", 1), waiting("free", 2, { options: undefined })];
  await h.command();
  await h.reply("archive it");
  await h.reply("ship on Friday");
  assert.deepEqual(h.sent, [
    { action: "answer", taskId: "t-opt", reviewId: "opt", text: "archive it" },
    { action: "answer", taskId: "t-free", reviewId: "free", text: "ship on Friday" },
  ]);
});

test("a refusal is one sentence that says why, and the question stays waiting", async () => {
  const h = harness();
  h.refuse(() => ({ kind: "error", status: 409, message: "the review belongs to a different task than the one shown" }));
  h.daemon.items = [waiting("r1", 1)];
  await h.command();
  await h.reply("Keep");
  assert.deepEqual(h.notices, ["The review belongs to a different task than the one shown. Nothing was sent."]);
});

test("a question another session answered first reads as answered elsewhere, not as the daemon's refusal", async () => {
  const h = harness();
  // The second of two home sessions with the same question open: its last read still lists it.
  h.refuse(() => ({ kind: "error", status: 409, message: HOME_DISPATCH_ALREADY_SETTLED }));
  h.daemon.items = [waiting("r1", 1)];
  await h.command();
  await h.reply("Keep");
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.notices, [settledLine("task r1")]);
  assert.match(h.notices[0]!, /^Already answered elsewhere/);
});

test("a question settled while its dialog is open sends nothing, on a pick or on paging on", async () => {
  const h = harness();
  const options = Array.from({ length: 5 }, (_, i) => `Option ${i + 1}`);
  h.daemon.items = [waiting("pick", 1), waiting("paged", 2, { options })];
  await h.command();
  // Answered in the dashboard while the first dialog was open.
  h.daemon.items = [waiting("paged", 2, { options })];
  await h.reply("Keep");
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.notices, [settledLine("task pick")]);
  // The paged one opens next; settled while its first page is open, its second page never opens.
  assert.equal(h.asked.length, 2);
  h.daemon.items = [];
  await h.reply(moreLabel(2));
  assert.equal(h.asked.length, 2);
  assert.equal(h.open(), 0);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.notices, [settledLine("task pick"), settledLine("task paged")]);
});

test("Headless mode turned off under an open dialog: the pick is not sent, and nothing more opens", async () => {
  const h = harness();
  const options = Array.from({ length: 5 }, (_, i) => `Option ${i + 1}`);
  h.daemon.items = [waiting("paged", 1, { options }), waiting("next", 2)];
  await h.command();
  h.daemon.off = true;
  await h.reply(moreLabel(2));
  assert.equal(h.asked.length, 1, "neither the next page nor the next question opens");
  assert.equal(h.open(), 0);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.notices, [HEADLESS_OFF]);
  assert.equal(h.dialog.waiting(), 0, "what it last read is dropped");
});

test("a stop that lands while a page is read again opens no next page", async () => {
  let reads = 0;
  let stop: () => void = () => undefined;
  const h = harness({
    inbox: async () => {
      reads += 1;
      // The command's read and the question's own; the re-read after the first page stops the dialog.
      if (reads === 3) stop();
      return { kind: "ok", value: inboxOf([waiting("paged", 1, { options: Array.from({ length: 5 }, (_, i) => `Option ${i + 1}`) })]) };
    },
  });
  stop = () => h.dialog.stop();
  await h.command();
  await h.reply(moreLabel(2));
  assert.equal(h.asked.length, 1);
  assert.equal(h.open(), 0);
});

test("a lined-up question answered elsewhere before its turn does not open", async () => {
  const h = harness();
  h.daemon.items = [waiting("r1", 1), waiting("r2", 2)];
  await h.command();
  h.daemon.items = [waiting("r1", 1)];
  await h.reply("Keep");
  assert.equal(h.asked.length, 1, "r2 left the inbox while r1 was open");
});

test("a pick made after the session moved on is still sent; paging on after it is not", async () => {
  const h = harness();
  const options = Array.from({ length: 5 }, (_, i) => `Option ${i + 1}`);
  h.daemon.items = [waiting("r1", 1), waiting("r2", 2, { options })];
  await h.command();
  // A `/clear`, a `/resume` or a reload stops the controller while the dialog is open.
  h.dialog.stop();
  await h.reply("Delete");
  assert.deepEqual(h.sent, [{ action: "answer", taskId: "t-r1", reviewId: "r1", option: "Delete" }]);
  assert.deepEqual(h.notices, ["Sent to task r1: Delete"]);
  assert.equal(h.asked.length, 1, "nothing else opens once stopped");

  const paged = harness();
  paged.daemon.items = [waiting("r2", 2, { options })];
  await paged.command();
  paged.dialog.stop();
  await paged.reply(moreLabel(2));
  assert.equal(paged.asked.length, 1, "the next page does not open");
  assert.deepEqual(paged.sent, []);
});

test("plans, diffs and dashboard-only items are listed with their links instead of opening", async () => {
  const h = harness();
  h.dialog.setDashboardUrl("http://127.0.0.1:7317/");
  h.daemon.items = [waiting("plan", 1, { kind: "plan", link: "/?plan=p&revision=1", options: undefined })];
  assert.equal(await h.command(), '"task plan" needs you in the dashboard: http://127.0.0.1:7317/?plan=p&revision=1');
  assert.equal(h.asked.length, 0);
});

test("the command with nothing waiting says so, and says so when the daemon did not answer", async () => {
  const h = harness();
  assert.equal(await h.command(), NOTHING_WAITING);
  const fresh = harness();
  fresh.daemon.down = true;
  assert.equal(await fresh.command(), NOT_READ);
});

test("the Answer count is how many questions the command would open, by the last read", () => {
  const h = harness();
  assert.equal(h.dialog.waiting(), 0);
  h.dialog.read(inboxOf([waiting("r1", 1), waiting("r2", 2), waiting("plan", 3, { kind: "plan", options: undefined })]));
  assert.equal(h.dialog.waiting(), 2, "what the dashboard keeps is not counted");
});

test("a retro's memory review is not lined up and not counted: the command names it and points at /mission-control-retros", async () => {
  const h = harness();
  h.daemon.items = [
    waiting("ask", 10),
    waiting("retro", 5, { kind: "plan-decisions", dashboardOnly: true, decisions: 2, retroReview: true }),
  ];
  h.dialog.read(inboxOf(h.daemon.items));
  assert.equal(h.dialog.waiting(), 1, "the banner's Answer count leaves the retro review out");
  const line = await h.command();
  assert.match(line, /^Opening 1 question\./);
  assert.match(line, /"task retro" has a retro review waiting: answer it in \/mission-control-retros\./);
  assert.equal(/needs you in the dashboard/.test(line), false);
  assert.equal(h.asked.length, 1);
  assert.match(h.asked[0]!.question, /task ask/);
  await h.reply("Keep");
  assert.equal(h.sent.length, 1, "only the ordinary question was answered here");

  const only = harness();
  only.daemon.items = [waiting("retro", 5, { kind: "plan-decisions", dashboardOnly: true, decisions: 2, retroReview: true })];
  const alone = await only.command();
  assert.match(alone, /answer it in \/mission-control-retros/);
  assert.equal(only.asked.length, 0);
});
