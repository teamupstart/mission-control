import assert from "node:assert/strict";
import test from "node:test";
import type { DaemonResult } from "../src/mod/client.ts";
import type { HomeDispatchTranscript } from "../src/shared/home-dispatch.ts";
import { POLL, createInboxController, type InboxControllerDeps } from "../src/modv2/hooks/inbox-controller.ts";
import { inbox, item } from "./helpers/modv2-inbox-fixtures.ts";

/** Lets every promise the controller started settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

const ok = <T,>(value: T): DaemonResult<T> => ({ kind: "ok", value });

function transcript(messages: { id: string; text: string }[], next: number, extra: Partial<HomeDispatchTranscript> = {}): DaemonResult<HomeDispatchTranscript> {
  return ok({
    sessionId: "s",
    messages: messages.map((m) => ({ ...m, role: "assistant" as const, tools: [], ts: 1 })),
    next,
    canMessage: true,
    state: "running",
    elapsedMs: 0,
    costUsd: null,
    subagents: [],
    ...extra,
  });
}

/** A fake daemon and a fake clock. Timers fire only when a test calls `fire`. */
function harness(overrides: Partial<InboxControllerDeps> = {}) {
  const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const calls: string[] = [];
  const deps: InboxControllerDeps = {
    register: async () => {
      calls.push("register");
      return ok({ sessionId: "s", repoRoot: null, created: true, offerLauncher: false, counts: { running: 0, waiting: 0 }, daemonVersion: "2", minModApi: 1, dashboardUrl: "http://127.0.0.1:7317/" });
    },
    inbox: async () => {
      calls.push("inbox");
      return ok(inbox([item({ taskId: "a" })]));
    },
    residents: async () => {
      calls.push("residents");
      return ok({ residents: [] });
    },
    transcript: async (taskId, since) => {
      calls.push(`transcript:${taskId}:${since}`);
      return transcript([], 0);
    },
    send: async (taskId, text) => {
      calls.push(`send:${taskId}:${text}`);
      return ok({ ok: true as const, at: 1 });
    },
    answer: async (request) => {
      calls.push(`answer:${JSON.stringify(request)}`);
      return ok({ taskId: request.taskId, reviewId: request.reviewId, sent: "option" in request ? request.option : request.text, at: 1 });
    },
    after: (ms, fn) => {
      const timer = { ms, fn, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
    now: async () => 50_000,
    redraw: () => undefined,
    log: () => undefined,
    ...overrides,
  };
  const live = () => timers.filter((t) => !t.cancelled);
  const fire = async (): Promise<number> => {
    const timer = live().shift();
    assert.ok(timer, "a timer is scheduled");
    timer.cancelled = true;
    timer.fn();
    await settle();
    return timer.ms;
  };
  return { ctl: createInboxController(deps), calls, live, fire };
}

test("Nothing is fetched until the pane is shown, and hiding it stops every timer", async () => {
  const { ctl, calls, live } = harness();
  await settle();
  assert.deepEqual(calls, []);
  ctl.setShown(true);
  await settle();
  assert.deepEqual(calls, ["register", "inbox", "residents"]);
  assert.equal(ctl.snapshot().health, "live");
  assert.deepEqual(ctl.snapshot().sections?.sessions.map((s) => s.taskId), ["a"]);
  ctl.setShown(false);
  assert.equal(live().length, 0);
});

test("A daemon that is down backs off, and an answer resets the schedule", async () => {
  let up = false;
  const { ctl, fire } = harness({
    register: async () => (up ? ok({ sessionId: "s", repoRoot: null, created: false, offerLauncher: false, counts: { running: 0, waiting: 0 }, daemonVersion: "2", minModApi: 1, dashboardUrl: "http://x/" }) : { kind: "down" }),
  });
  ctl.setShown(true);
  await settle();
  assert.equal(ctl.snapshot().health, "down");
  assert.equal(await fire(), POLL.listMs);
  assert.equal(await fire(), POLL.listMs * 2);
  up = true;
  assert.equal(await fire(), POLL.listMs * 4);
  assert.equal(ctl.snapshot().health, "live");
  assert.equal(await fire(), POLL.listMs);
});

test("Following reads the whole conversation once, then only what is new, without repeats", async () => {
  const replies = [transcript([{ id: "1", text: "one" }], 100), transcript([{ id: "1", text: "one" }, { id: "2", text: "two" }], 180)];
  const { ctl, calls, fire } = harness({
    transcript: async (taskId, since) => {
      calls.push(`transcript:${taskId}:${since}`);
      return replies.shift() ?? transcript([], 180);
    },
  });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  await fire(); // the list's next poll
  await fire(); // the chat's next read
  assert.ok(calls.includes("transcript:a:0"));
  assert.ok(calls.includes("transcript:a:100"));
  assert.deepEqual(ctl.snapshot().chat?.messages.map((m) => m.id), ["1", "2"]);
});

test("A conversation whose session ended stays readable and stops polling", async () => {
  const { ctl, live } = harness({ transcript: async () => ({ kind: "error", status: 409 }) });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  assert.equal(ctl.snapshot().chat?.ended, true);
  assert.equal(live().length, 1, "only the list keeps polling");
});

test("A send clears only what was sent; a refused send keeps the draft", async () => {
  let refuse = false;
  const { ctl, calls } = harness({
    send: async (taskId, text) => {
      calls.push(`send:${taskId}:${text}`);
      return refuse ? { kind: "error", status: 409, message: "session is ending" } : ok({ ok: true as const, at: 1 });
    },
  });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();

  ctl.setDraft("   ");
  await ctl.send("   ");
  assert.equal(ctl.snapshot().notice?.text, "Write a message first.");
  assert.ok(!calls.some((c) => c.startsWith("send:")));

  ctl.setDraft("also check lint");
  await ctl.send("also check lint");
  assert.equal(ctl.snapshot().chat?.draft, "");

  refuse = true;
  ctl.setDraft("and the docs");
  await ctl.send("and the docs");
  assert.equal(ctl.snapshot().chat?.draft, "and the docs");
  assert.equal(ctl.snapshot().notice?.text, "Not sent: session is ending");
});

test("A second Enter while a message is on its way is not a second message", async () => {
  let release: () => void = () => undefined;
  const { ctl, calls } = harness({
    send: (taskId, text) => {
      calls.push(`send:${taskId}:${text}`);
      return new Promise((resolve) => (release = () => resolve(ok({ ok: true as const, at: 1 }))));
    },
  });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  const first = ctl.send("hello");
  await ctl.send("hello");
  release();
  await first;
  assert.equal(calls.filter((c) => c.startsWith("send:")).length, 1);
});

test("Back keeps the draft for that session, and following it again brings it back", async () => {
  const { ctl } = harness();
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  ctl.setDraft("half a thought");
  ctl.back();
  assert.equal(ctl.snapshot().chat, null);
  ctl.follow({ taskId: "b", title: "Other" });
  assert.equal(ctl.snapshot().chat?.draft, "");
  ctl.follow({ taskId: "a", title: "Fix auth" });
  assert.equal(ctl.snapshot().chat?.draft, "half a thought");
});

test("The snapshot carries when the list was read, so a card measures waits from what it shows", async () => {
  let clock = 50_000;
  const { ctl, fire } = harness({ now: async () => clock });
  assert.equal(ctl.snapshot().now, 0, "nothing read yet");
  ctl.setShown(true);
  await settle();
  assert.equal(ctl.snapshot().now, 50_000);
  clock = 55_000;
  await fire();
  assert.equal(ctl.snapshot().now, 55_000);
});

const QUESTION = { reviewId: "r1", kind: "question" as const, question: "Delete the shim?", options: ["Yes", "No"], allowsText: true, dashboardOnly: false };

/** A daemon whose inbox has one waiting question while `state.listed` holds. */
function asking(overrides: Partial<InboxControllerDeps> = {}) {
  const state = { listed: true, reads: 0 };
  const h = harness({
    inbox: async () => (state.reads++, ok(inbox(state.listed ? [item({ taskId: "ask", title: "auth-docs", state: "waiting", pending: QUESTION })] : [], state.listed ? ["ask"] : []))),
    ...overrides,
  });
  return { ...h, state };
}

const waiting = (ctl: ReturnType<typeof createInboxController>): string[] => ctl.snapshot().sections?.needsYou.map((i) => i.taskId) ?? [];

test("Choosing an option answers the question, hides it at once, and reads the list again", async () => {
  const { ctl, calls, state } = asking();
  ctl.setShown(true);
  await settle();
  assert.deepEqual(waiting(ctl), ["ask"]);
  const before = state.reads;

  await ctl.answer({ taskId: "ask", reviewId: "r1" }, { option: "Yes" });
  await settle();
  assert.ok(calls.includes("answer:" + JSON.stringify({ taskId: "ask", reviewId: "r1", option: "Yes" })));
  assert.deepEqual(waiting(ctl), [], "the answered ask leaves Needs you before the daemon drops it");
  assert.deepEqual(ctl.snapshot().notice, { tone: "ok", text: 'Sent to "auth-docs": Yes' });
  assert.ok(state.reads > before, "the list is read again at once");
  assert.equal(ctl.snapshot().answering, null);
});

test("Free text is sent as typed; a blank answer is refused before anything is sent", async () => {
  const { ctl, calls } = asking();
  ctl.setShown(true);
  await settle();

  await ctl.answer({ taskId: "ask", reviewId: "r1" }, { text: "   " });
  assert.equal(ctl.snapshot().notice?.text, "Write an answer first.");
  assert.ok(!calls.some((c) => c.startsWith("answer:")));

  ctl.setAnswerDraft("r1", "keep it one more release");
  assert.equal(ctl.snapshot().answerDrafts.get("r1"), "keep it one more release");
  await ctl.answer({ taskId: "ask", reviewId: "r1" }, { text: "keep it one more release" });
  assert.ok(calls.includes("answer:" + JSON.stringify({ taskId: "ask", reviewId: "r1", text: "keep it one more release" })));
  assert.equal(ctl.snapshot().answerDrafts.get("r1"), undefined, "a sent answer's draft is cleared");
});

test("A refused answer keeps the question and the draft, says why in v1's words, and a 409 reads the list again", async () => {
  const { ctl, state } = asking({ answer: async () => ({ kind: "error", status: 409, message: "The question on ask was replaced." }) });
  ctl.setShown(true);
  await settle();
  ctl.setAnswerDraft("r1", "no");
  const before = state.reads;
  await ctl.answer({ taskId: "ask", reviewId: "r1" }, { text: "no" });
  await settle();
  assert.deepEqual(waiting(ctl), ["ask"]);
  assert.equal(ctl.snapshot().answerDrafts.get("r1"), "no");
  assert.deepEqual(ctl.snapshot().notice, { tone: "error", text: "The question on this worker was replaced. Nothing was sent." });
  assert.ok(state.reads > before, "a question that moved on is read again");

  const down = asking({ answer: async () => ({ kind: "down" }) });
  down.ctl.setShown(true);
  await settle();
  await down.ctl.answer({ taskId: "ask", reviewId: "r1" }, { option: "Yes" });
  assert.equal(down.ctl.snapshot().notice?.text, "Mission Control is not running, so nothing was sent.");
});

test("A second press while an answer is on its way is not a second answer", async () => {
  let release: () => void = () => undefined;
  const { ctl, calls } = asking({
    answer: (request) => {
      calls.push("answer:" + request.reviewId);
      return new Promise((resolve) => (release = () => resolve(ok({ taskId: request.taskId, reviewId: request.reviewId, sent: "Yes", at: 1 }))));
    },
  });
  ctl.setShown(true);
  await settle();
  const first = ctl.answer({ taskId: "ask", reviewId: "r1" }, { option: "Yes" });
  assert.equal(ctl.snapshot().answering, "r1");
  await ctl.answer({ taskId: "ask", reviewId: "r1" }, { option: "No" });
  release();
  await first;
  assert.equal(calls.filter((c) => c.startsWith("answer:")).length, 1);
});

test("An ask that is no longer waiting is not answered", async () => {
  const { ctl, calls } = asking();
  ctl.setShown(true);
  await settle();
  await ctl.answer({ taskId: "ask", reviewId: "r0" }, { option: "Yes" });
  assert.equal(ctl.snapshot().notice?.text, "This question is no longer waiting. Nothing was sent.");
  assert.ok(!calls.some((c) => c.startsWith("answer:")));
});

test("An answered ask stays hidden while the daemon still lists it, and is forgotten once it is gone", async () => {
  const { ctl, fire, state } = asking();
  ctl.setShown(true);
  await settle();
  await ctl.answer({ taskId: "ask", reviewId: "r1" }, { option: "Yes" });
  await settle();
  await fire();
  assert.deepEqual(waiting(ctl), [], "still listed by the daemon, still hidden");
  state.listed = false;
  await fire();
  state.listed = true;
  await fire();
  assert.deepEqual(waiting(ctl), ["ask"], "the same ask asked again after it left is shown again");
});
