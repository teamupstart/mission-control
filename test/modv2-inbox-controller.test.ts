import assert from "node:assert/strict";
import test from "node:test";
import type { DaemonResult } from "../src/mod/client.ts";
import type { HomeDispatchTranscript } from "../src/shared/home-dispatch.ts";
import { NOT_READ, POLL, createInboxController, type InboxControllerDeps } from "../src/modv2/hooks/inbox-controller.ts";
import { MOD_API_REFUSED_STATUS } from "../src/modv2/hooks/version.ts";
import { inbox, item, resident } from "./helpers/modv2-inbox-fixtures.ts";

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
    launchContext: async (taskId) => {
      calls.push(`launch:${taskId}`);
      return { kind: "error", status: 404 };
    },
    send: async (taskId, text) => {
      calls.push(`send:${taskId}:${text}`);
      return ok({ ok: true as const, at: 1 });
    },
    answer: async (request) => {
      calls.push(`answer:${JSON.stringify(request)}`);
      const sent = request.action === "approve_plan" ? "Approved" : (("option" in request ? request.option : undefined) ?? ("text" in request ? request.text : undefined) ?? "");
      return ok({ taskId: request.taskId, reviewId: request.reviewId, sent, at: 1 });
    },
    residentAction: async (runId, action) => {
      calls.push(`resident:${runId}:${action}`);
      return ok({ ok: true });
    },
    fix: async (request) => {
      calls.push(`fix:${JSON.stringify(request)}`);
      return ok({ ok: true as const, fixId: request.fixId, runId: request.runId, idempotent: false, status: "running" as const, phase: "review" });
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

test("A daemon that needs a newer mod shows the pane as outdated and reads no inbox", async () => {
  const { ctl, calls } = harness({
    register: async () => {
      calls.push("register");
      return { kind: "error", status: MOD_API_REFUSED_STATUS, message: "refused" };
    },
  });
  ctl.setShown(true);
  await settle();
  assert.equal(ctl.snapshot().health, "outdated");
  assert.deepEqual(calls, ["register"]);
  ctl.setShown(false);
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

test("Each chat read carries the live state, elapsed time and subagents, never the cost, and the next read replaces them", async () => {
  const subagents = [{ type: "Explore", state: "running" as const, elapsedMs: 1_000, description: null }];
  const replies = [transcript([], 100, { elapsedMs: 60_000, subagents, costUsd: 3 }), transcript([], 100, { state: "done", elapsedMs: 90_000 })];
  const { ctl, fire } = harness({ transcript: async () => replies.shift() ?? transcript([], 100) });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  assert.equal(ctl.snapshot().chat?.live, null, "nothing live before the first read answers");
  await settle();
  assert.deepEqual(ctl.snapshot().chat?.live, { state: "running", elapsedMs: 60_000, subagents });
  await fire(); // the list's next poll
  await fire(); // the chat's next read
  assert.deepEqual(ctl.snapshot().chat?.live, { state: "done", elapsedMs: 90_000, subagents: [] });
});

test("A conversation whose session ended stays readable and stops polling", async () => {
  const { ctl, live } = harness({ transcript: async () => ({ kind: "error", status: 409 }) });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  assert.equal(ctl.snapshot().chat?.ended, true);
  assert.equal(live().length, 1, "only the list keeps polling");
});

test("A refused read is final: polling stops and the daemon's reason shows", async () => {
  const { ctl, live } = harness({ transcript: async () => ({ kind: "error", status: 403, message: "the task belongs to a different repository" }) });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  assert.equal(ctl.snapshot().chat?.ended, true);
  assert.equal(ctl.snapshot().chat?.error, "the task belongs to a different repository");
  assert.equal(live().length, 1, "only the list keeps polling");
});

test("A transient read failure keeps retrying", async () => {
  const { ctl, live } = harness({ transcript: async () => ({ kind: "error", status: 500 }) });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  assert.equal(ctl.snapshot().chat?.ended, false);
  assert.equal(ctl.snapshot().chat?.error, "Couldn't read the conversation. Retrying…");
  assert.equal(live().length, 2, "the chat loop is still polling");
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
  assert.ok(calls.includes("answer:" + JSON.stringify({ action: "answer", taskId: "ask", reviewId: "r1", option: "Yes" })));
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
  assert.ok(calls.includes("answer:" + JSON.stringify({ action: "answer", taskId: "ask", reviewId: "r1", text: "keep it one more release" })));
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

const PLAN = { reviewId: "p1", kind: "plan" as const, summary: "Split the auth module", revisionHash: "abcdef0123456789", allowsText: false, dashboardOnly: false };
const SHOWN = { taskId: "t-plan", reviewId: "p1", revisionHash: "abcdef0123456789" };

/** A daemon whose inbox has one plan to approve, at `state.revision`, while `state.listed` holds. */
function planning(overrides: Partial<InboxControllerDeps> = {}) {
  const state = { listed: true, revision: PLAN.revisionHash, reads: 0 };
  const h = harness({
    inbox: async () => {
      state.reads++;
      const rows = state.listed ? [item({ taskId: "t-plan", title: "auth-split", state: "waiting", pending: { ...PLAN, revisionHash: state.revision } })] : [];
      return ok(inbox(rows, state.listed ? ["t-plan"] : []));
    },
    ...overrides,
  });
  return { ...h, state };
}

const answers = (calls: readonly string[]) => calls.filter((c) => c.startsWith("answer:")).map((c) => JSON.parse(c.slice("answer:".length)));

test("Approving a plan sends approve_plan for the revision read, hides it at once, and reads the list again", async () => {
  const { ctl, calls, state } = planning();
  ctl.setShown(true);
  await settle();
  const before = state.reads;
  await ctl.approve(SHOWN);
  await settle();
  assert.deepEqual(answers(calls), [{ action: "approve_plan", taskId: "t-plan", reviewId: "p1", revisionHash: "abcdef0123456789" }]);
  assert.deepEqual(waiting(ctl), []);
  assert.deepEqual(ctl.snapshot().notice, { tone: "ok", text: 'Sent to "auth-split": Approved' });
  assert.ok(state.reads > before);
});

test("Request changes opens one field per plan revision; blank feedback is refused and sent feedback clears it", async () => {
  const { ctl, calls } = planning();
  ctl.setShown(true);
  await settle();
  ctl.toggleChanges(SHOWN);
  assert.equal(ctl.snapshot().changing, "p1@abcdef0123456789");
  await ctl.requestChanges(SHOWN, "  ");
  assert.equal(ctl.snapshot().notice?.text, "Say what should change first.");
  assert.deepEqual(answers(calls), []);

  ctl.setChangesDraft(SHOWN, "keep the session cache");
  assert.equal(ctl.snapshot().changeDrafts.get("p1@abcdef0123456789"), "keep the session cache");
  await ctl.requestChanges(SHOWN, "keep the session cache");
  assert.deepEqual(answers(calls), [{ action: "request_changes", taskId: "t-plan", reviewId: "p1", text: "keep the session cache" }]);
  assert.equal(ctl.snapshot().changing, null, "the field closes once the changes are sent");
  assert.equal(ctl.snapshot().changeDrafts.size, 0);
  assert.deepEqual(waiting(ctl), []);

  ctl.toggleChanges(SHOWN);
  ctl.toggleChanges(SHOWN);
  assert.equal(ctl.snapshot().changing, null, "a second press closes the field");
});

test("A plan revised since it was read is neither approved nor sent changes, and says which revision shows now", async () => {
  const { ctl, calls, state, fire } = planning();
  ctl.setShown(true);
  await settle();
  ctl.toggleChanges(SHOWN);
  ctl.setChangesDraft(SHOWN, "old feedback");
  state.revision = "fedcba9876543210";
  await fire();

  await ctl.approve(SHOWN);
  assert.deepEqual(ctl.snapshot().notice, { tone: "error", text: "The plan changed since you read it. Revision fedcba98 is now shown. Review it, then approve. Nothing was sent." });
  await ctl.requestChanges(SHOWN, "old feedback");
  assert.equal(ctl.snapshot().notice?.text, "The plan changed since you read it. Revision fedcba98 is now shown. Review it, then send changes. Nothing was sent.");
  assert.deepEqual(answers(calls), []);
  assert.equal(ctl.snapshot().changing, null, "the field for the old revision is closed");
  assert.equal(ctl.snapshot().changeDrafts.size, 0, "feedback written for the old revision is let go");

  state.listed = false;
  await fire();
  await ctl.approve(SHOWN);
  assert.equal(ctl.snapshot().notice?.text, "The plan changed since you read it. Review it, then approve. Nothing was sent.");
});

test("A refused decision keeps the plan and what was typed, says why in v1's words, and a 409 reads the list again", async () => {
  const { ctl, state } = planning({ answer: async () => ({ kind: "error", status: 409, message: "The plan on t-plan was revised." }) });
  ctl.setShown(true);
  await settle();
  ctl.toggleChanges(SHOWN);
  ctl.setChangesDraft(SHOWN, "smaller steps");
  const before = state.reads;
  await ctl.requestChanges(SHOWN, "smaller steps");
  await settle();
  assert.deepEqual(waiting(ctl), ["t-plan"]);
  assert.equal(ctl.snapshot().changing, "p1@abcdef0123456789");
  assert.equal(ctl.snapshot().changeDrafts.get("p1@abcdef0123456789"), "smaller steps");
  assert.deepEqual(ctl.snapshot().notice, { tone: "error", text: "The plan on this worker was revised. Nothing was sent." });
  assert.ok(state.reads > before);
});

test("A second approval while a decision is on its way is not a second decision", async () => {
  let release: () => void = () => undefined;
  const { ctl, calls } = planning({
    answer: (request) => {
      calls.push("answer:" + JSON.stringify(request));
      return new Promise((resolve) => (release = () => resolve(ok({ taskId: request.taskId, reviewId: request.reviewId, sent: "Approved", at: 1 }))));
    },
  });
  ctl.setShown(true);
  await settle();
  const first = ctl.approve(SHOWN);
  assert.equal(ctl.snapshot().answering, "p1");
  await ctl.approve(SHOWN);
  await ctl.requestChanges(SHOWN, "wait");
  release();
  await first;
  assert.equal(answers(calls).length, 1);
});

/** A daemon with one resident, whose state a test changes between reads. */
function residing(overrides: Partial<InboxControllerDeps> = {}) {
  const state = { loopState: "waiting" as "waiting" | "paused" | "working", reads: 0 };
  const h = harness({
    residents: async () => (state.reads++, ok({ residents: [resident({ runId: "r1", taskId: "task-librarian", name: "Librarian", loopState: state.loopState })] })),
    ...overrides,
  });
  return { ...h, state };
}

const LIBRARIAN = { runId: "r1", name: "Librarian" };

test("Pausing a resident sends the action, says so in v1's words, and reads the list again", async () => {
  const { ctl, calls, state } = residing();
  ctl.setShown(true);
  await settle();
  const before = state.reads;
  state.loopState = "paused";
  await ctl.residentAction(LIBRARIAN, "pause");
  await settle();
  assert.ok(calls.includes("resident:r1:pause"));
  assert.deepEqual(ctl.snapshot().notice, { tone: "ok", text: "Librarian: paused." });
  assert.ok(state.reads > before, "the list is read again at once");
  assert.equal(ctl.snapshot().sections?.residents[0]?.loopState, "paused");
  assert.equal(ctl.snapshot().acting, null);

  await ctl.residentAction(LIBRARIAN, "resume");
  assert.deepEqual(ctl.snapshot().notice, { tone: "ok", text: "Librarian: resumed." });
  await ctl.residentAction(LIBRARIAN, "run-now");
  assert.deepEqual(ctl.snapshot().notice, { tone: "ok", text: "Librarian: run requested." });
});

test("An action the resident's state no longer allows is not sent", async () => {
  const { ctl, calls, state } = residing();
  state.loopState = "working";
  ctl.setShown(true);
  await settle();
  await ctl.residentAction(LIBRARIAN, "run-now");
  await ctl.residentAction(LIBRARIAN, "resume");
  await ctl.residentAction({ runId: "gone", name: "Gardener" }, "pause");
  assert.ok(!calls.some((c) => c.startsWith("resident:")));
  assert.deepEqual(ctl.snapshot().notice, { tone: "error", text: "Gardener changed since it was read. Nothing was sent." });
});

test("A refused resident action says why in v1's words, and a 409 reads the list again", async () => {
  const { ctl, state } = residing({ residentAction: async () => ({ kind: "error", status: 409, message: "The resident session is unavailable." }) });
  ctl.setShown(true);
  await settle();
  const before = state.reads;
  await ctl.residentAction(LIBRARIAN, "pause");
  await settle();
  assert.deepEqual(ctl.snapshot().notice, { tone: "error", text: "The resident session is unavailable. Nothing was sent." });
  assert.ok(state.reads > before);

  const down = residing({ residentAction: async () => ({ kind: "down" }) });
  down.ctl.setShown(true);
  await settle();
  await down.ctl.residentAction(LIBRARIAN, "run-now");
  assert.equal(down.ctl.snapshot().notice?.text, "Mission Control is not running, so nothing was sent.");
});

test("A second press while a resident action is on its way is not a second action", async () => {
  let release: () => void = () => undefined;
  const sent: string[] = [];
  const { ctl } = residing({
    residentAction: (runId, action) => {
      sent.push(runId + ":" + action);
      return new Promise((resolve) => (release = () => resolve(ok({ ok: true }))));
    },
  });
  ctl.setShown(true);
  await settle();
  const first = ctl.residentAction(LIBRARIAN, "run-now");
  assert.equal(ctl.snapshot().acting, "r1");
  await ctl.residentAction(LIBRARIAN, "pause");
  release();
  await first;
  assert.deepEqual(sent, ["r1:run-now"]);
  assert.equal(ctl.snapshot().acting, null);
});

/** An inbox of two running sessions, the later-launched one changed last. */
const launched = () => ok(inbox([item({ taskId: "late", title: "late", startedAt: 200, changedAt: 9 }), item({ taskId: "early", title: "early", startedAt: 100, changedAt: 1 })]));

test("The shortcuts flag numbers Running by launch and carries the chords; off, the pane is as it was", async () => {
  const { ctl } = harness({ inbox: async () => launched() });
  ctl.setShown(true);
  await settle();
  assert.equal(ctl.snapshot().shortcuts, null);
  assert.deepEqual(ctl.snapshot().sections?.sessions.map((s) => s.taskId), ["late", "early"]);
  ctl.setShortcuts(true);
  ctl.setChords(new Map([["mission-session-1", "ctrl+x 1"]]));
  assert.deepEqual(ctl.snapshot().sections?.sessions.map((s) => s.taskId), ["early", "late"]);
  assert.deepEqual(ctl.snapshot().shortcuts, { chords: new Map([["mission-session-1", "ctrl+x 1"]]), sheet: false });
  assert.equal(ctl.toggleSheet(), true);
  ctl.setShortcuts(false);
  assert.equal(ctl.snapshot().shortcuts, null, "turning the flag off closes the sheet with it");
  ctl.setShortcuts(true);
  assert.equal(ctl.snapshot().shortcuts?.sheet, false);
});

test("Following a session closes the sheet, so a jump always lands on the chat", async () => {
  const { ctl } = harness({ inbox: async () => launched() });
  ctl.setShown(true);
  await settle();
  // After the registration, which sets the flag from the daemon's answer, as the plugin does.
  ctl.setShortcuts(true);
  ctl.toggleSheet();
  ctl.follow({ taskId: "early", title: "early" });
  assert.equal(ctl.snapshot().shortcuts?.sheet, false);
  assert.equal(ctl.snapshot().chat?.taskId, "early");
});

test("Every shortcut reads the list fresh, so a session launched since the last poll already has its number", async () => {
  let reads = 0;
  let items = [item({ taskId: "early", title: "early", startedAt: 100 })];
  const { ctl } = harness({ inbox: async () => (reads++, ok(inbox(items))) });
  ctl.setShortcuts(true);
  assert.deepEqual(await ctl.slot("session", 1), { kind: "follow", target: { taskId: "early", title: "early" } });
  assert.equal(reads, 1, "the list was read for the shortcut");
  items = [...items, item({ taskId: "late", title: "late", startedAt: 200 })];
  assert.deepEqual(await ctl.slot("session", 2), { kind: "follow", target: { taskId: "late", title: "late" } }, "launched a moment ago, within one poll");
  assert.equal(reads, 2);
  ctl.follow({ taskId: "late", title: "late" });
  assert.deepEqual(await ctl.step(1), { kind: "follow", target: { taskId: "early", title: "early" } }, "] from the last wraps to the first");
});

test("A shortcut falls back to the last list when a fresh read fails", async () => {
  let up = true;
  const { ctl } = harness({ inbox: async () => (up ? launched() : ({ kind: "down" }) as DaemonResult<never>) });
  ctl.setShortcuts(true);
  await ctl.slot("session", 1);
  up = false;
  assert.deepEqual(await ctl.slot("session", 2), { kind: "follow", target: { taskId: "late", title: "late" } });
});

test("Hiding the pane drops the sheet, so the pane reopens on the list and the sheet chord shows it again", async () => {
  const { ctl } = harness({ inbox: async () => launched() });
  ctl.setShown(true);
  await settle();
  ctl.setShortcuts(true);
  assert.equal(ctl.toggleSheet(), true);
  ctl.setShown(false);
  assert.equal(ctl.snapshot().shortcuts?.sheet, false, "the banner's toggle closed the pane with the sheet up");
  ctl.setShown(true);
  assert.equal(ctl.snapshot().shortcuts?.sheet, false, "reopening shows the list");
  ctl.setShown(false);
  assert.equal(ctl.toggleSheet(), true, "the first ctrl+x / after a close shows the sheet, not a hidden toggle");
});

test("Each list read carries the shortcuts flag, so turning it on or off shows at the next poll", async () => {
  let flag: boolean | undefined = false;
  const { ctl, fire } = harness({ inbox: async () => ok({ ...inbox([item({ taskId: "late", title: "late", startedAt: 200, changedAt: 9 }), item({ taskId: "early", title: "early", startedAt: 100, changedAt: 1 })]), keyboardShortcuts: flag }) });
  ctl.setShown(true);
  await settle();
  assert.equal(ctl.snapshot().shortcuts, null);
  flag = true;
  await fire();
  assert.ok(ctl.snapshot().shortcuts, "on without a chord pressed");
  assert.deepEqual(ctl.snapshot().sections?.sessions.map((s) => s.taskId), ["early", "late"], "Running in launch order");
  ctl.toggleSheet();
  flag = undefined;
  await fire();
  assert.ok(ctl.snapshot().shortcuts?.sheet, "an older daemon's answer, without the field, leaves the flag as it was");
  flag = false;
  await fire();
  assert.equal(ctl.snapshot().shortcuts, null, "off at the next poll, sheet and keycaps gone");
  assert.deepEqual(ctl.snapshot().sections?.sessions.map((s) => s.taskId), ["late", "early"]);
});

test("Headless mode turned off answers 404, which clears the shortcuts like an explicit off", async () => {
  let off = false;
  const { ctl, fire } = harness({ inbox: async () => (off ? { kind: "error", status: 404 } : ok({ ...inbox([item({ taskId: "a" })]), keyboardShortcuts: true })) as DaemonResult<never> });
  ctl.setShown(true);
  await settle();
  assert.ok(ctl.snapshot().shortcuts, "on while the flag is on");
  off = true;
  await fire();
  assert.equal(ctl.snapshot().shortcuts, null, "the 404 clears keycaps and the sheet");
});

test("The daemon's flag-off answer (kind off) clears the shortcuts and the sheet", async () => {
  let off = false;
  const { ctl, fire } = harness({ inbox: async () => (off ? { kind: "off" } : ok({ ...inbox([item({ taskId: "a" })]), keyboardShortcuts: true })) as DaemonResult<never> });
  ctl.setShown(true);
  await settle();
  ctl.toggleSheet();
  assert.ok(ctl.snapshot().shortcuts?.sheet, "the sheet is up while the flag is on");
  off = true;
  await fire();
  assert.equal(ctl.snapshot().shortcuts, null, "keycaps and sheet are gone");
  assert.equal(ctl.snapshot().health, "off");
});

test("A shortcut while the daemon has never answered says so instead of opening nothing", async () => {
  const { ctl } = harness({ inbox: async () => ({ kind: "down" }) as DaemonResult<never> });
  ctl.setShortcuts(true);
  assert.deepEqual(await ctl.slot("resident", 1), { kind: "refused", text: NOT_READ });
  assert.deepEqual(await ctl.step(-1), { kind: "refused", text: NOT_READ });
});

test("ctrl+x i steps back from a conversation or the sheet to the list, and only the list lets the pane close", async () => {
  const { ctl } = harness({ inbox: async () => launched() });
  ctl.setShown(true);
  await settle();
  ctl.follow({ taskId: "early", title: "early" });
  assert.equal(ctl.toList(), false, "with the flag off the chord is the plain show-and-hide");
  assert.equal(ctl.snapshot().chat?.taskId, "early");
  ctl.setShortcuts(true);
  ctl.setDraft("half a thought");
  assert.equal(ctl.toList(), true);
  assert.equal(ctl.snapshot().chat, null);
  assert.equal(ctl.toList(), false, "on the list there is nothing to step back from");
  ctl.toggleSheet();
  assert.equal(ctl.toList(), true);
  assert.equal(ctl.snapshot().shortcuts?.sheet, false);
  ctl.follow({ taskId: "early", title: "early" });
  assert.equal(ctl.snapshot().chat?.draft, "half a thought", "the draft waits for the conversation");
});

const LAUNCH = {
  sessionId: "w",
  bytes: 30,
  sections: [
    { id: "skill", label: "Task skill", token: "bugfix skill", state: "sent" as const, detail: ".claude/skills/bugfix/SKILL.md", bytes: 30, text: "# Bug fix", format: "markdown" as const, note: null },
  ],
};

/** A transcript whose first turn is a dispatched task's launch. */
function launchTranscript(next: number): DaemonResult<HomeDispatchTranscript> {
  const read = transcript([], next);
  if (read.kind !== "ok") return read;
  return ok({ ...read.value, messages: [{ id: "1", role: "user", text: "composed", tools: [], ts: 1, presentation: { kind: "launch", displayText: "fix it" } }] });
}

test("The launch card is read once, when the launch turn first shows, and never on the chat poll", async () => {
  const replies = [launchTranscript(100), transcript([{ id: "2", text: "two" }], 180)];
  const { ctl, calls, fire } = harness({
    transcript: async () => replies.shift() ?? transcript([], 180),
    launchContext: async (taskId) => {
      calls.push(`launch:${taskId}`);
      return ok(LAUNCH);
    },
  });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  assert.deepEqual(ctl.snapshot().chat?.launch, { read: LAUNCH, open: false, section: null });
  await fire(); // the list's next poll
  await fire(); // the chat's next read
  assert.equal(calls.filter((c) => c.startsWith("launch:")).length, 1);
});

test("A conversation with no launch turn reads no card", async () => {
  const { ctl, calls } = harness({ transcript: async () => transcript([{ id: "1", text: "hello" }], 10) });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  assert.equal(ctl.snapshot().chat?.launch, null);
  assert.ok(!calls.some((c) => c.startsWith("launch:")));
});

test("What the person opened stays open across polls, Back and following again", async () => {
  const { ctl, calls, fire } = harness({
    transcript: async (_taskId, since) => (since === 0 ? launchTranscript(100) : transcript([], 100)),
    launchContext: async (taskId) => {
      calls.push(`launch:${taskId}`);
      return ok(LAUNCH);
    },
  });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  ctl.toggleLaunch("a");
  ctl.toggleLaunchSection("a", "skill");
  await fire();
  await fire();
  assert.deepEqual(ctl.snapshot().chat?.launch, { read: LAUNCH, open: true, section: "skill" });
  ctl.back();
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  assert.deepEqual(ctl.snapshot().chat?.launch, { read: LAUNCH, open: true, section: "skill" }, "kept, and not read again");
  assert.equal(calls.filter((c) => c.startsWith("launch:")).length, 1);
  // A second press on the open section closes it; one open at a time.
  ctl.toggleLaunchSection("a", "skill");
  assert.equal(ctl.snapshot().chat?.launch?.section, null);
});

test("A card that could not be read is read again when the person opens it", async () => {
  const answers: DaemonResult<typeof LAUNCH>[] = [{ kind: "down" }, ok(LAUNCH)];
  const { ctl } = harness({
    transcript: async () => launchTranscript(100),
    launchContext: async () => answers.shift() ?? ok(LAUNCH),
  });
  ctl.setShown(true);
  ctl.follow({ taskId: "a", title: "Fix auth" });
  await settle();
  assert.equal(ctl.snapshot().chat?.launch?.read, "failed");
  ctl.toggleLaunch("a");
  await settle();
  assert.deepEqual(ctl.snapshot().chat?.launch, { read: LAUNCH, open: true, section: null });
});

// ---- a multi-decision form (a retro's memory review), answered one decision at a time ----

const FORM = (revisionHash = "h1") => ({
  revisionHash,
  body: "## memory-one\nFirst memory text.\n\n## memory-two\nSecond.\n\n## memory-three\nThird.",
  decisions: ["memory-one", "memory-two", "memory-three"].map((id) => ({
    id, question: `Commit ${id}?`, allowsText: true,
    options: [{ id: "add", label: "Commit this memory" }, { id: "skip", label: "Skip it" }],
  })),
});
const FORM_PENDING = (form = FORM()) => ({ reviewId: "rf", kind: "plan-decisions" as const, question: "Retro", allowsText: false, dashboardOnly: true, decisions: 3, form });
const TARGET = (revisionHash = "h1") => ({ taskId: "retro", reviewId: "rf", revisionHash });

function formHarness(overrides: Partial<InboxControllerDeps> = {}) {
  const state = { form: FORM() };
  const h = harness({
    inbox: async () => ok(inbox([item({ taskId: "retro", title: "retro", state: "waiting", pending: FORM_PENDING(state.form) })], ["retro"])),
    ...overrides,
  });
  return { ...h, state };
}

const sentAnswers = (calls: string[]) => calls.filter((c) => c.startsWith("answer:")).map((c) => JSON.parse(c.slice(7)));

test("A form is walked one decision at a time; going back keeps every answer; Submit waits for all of them", async () => {
  const { ctl, calls } = formHarness();
  ctl.setShown(true);
  await settle();
  ctl.formChoose(TARGET(), "memory-one", "add");
  assert.equal(ctl.snapshot().forms?.get("rf")?.step, 1, "choosing moves to the next memory");
  ctl.formStep(TARGET(), -1);
  assert.equal(ctl.snapshot().forms?.get("rf")?.step, 0);
  assert.deepEqual(ctl.snapshot().forms?.get("rf")?.answers.get("memory-one"), { option: "add" }, "going back keeps the answer");
  await ctl.formSubmit(TARGET());
  assert.match(ctl.snapshot().notice?.text ?? "", /2 left/);
  assert.deepEqual(sentAnswers(calls), [], "nothing is sent before every memory has an answer");

  ctl.formChoose(TARGET(), "memory-two", "skip");
  await ctl.formRewrite(TARGET(), "memory-three", "  my own\nwording ");
  await ctl.formSubmit(TARGET());
  await settle();
  assert.deepEqual(sentAnswers(calls), [{
    action: "answer_decisions", taskId: "retro", reviewId: "rf", revisionHash: "h1",
    answers: [
      { decisionId: "memory-one", option: "add" },
      { decisionId: "memory-two", option: "skip" },
      { decisionId: "memory-three", text: "  my own\nwording " },
    ],
  }]);
  assert.deepEqual(ctl.snapshot().sections?.needsYou.map((i) => i.taskId), [], "the answered form leaves Needs you at once");
  assert.equal(ctl.snapshot().forms?.has("rf"), false);
});

test("Wording typed but not applied blocks Submit; applying it, choosing an option or clearing it unblocks", async () => {
  const { ctl, calls } = formHarness();
  ctl.setShown(true);
  await settle();
  for (const id of ["memory-one", "memory-two", "memory-three"]) ctl.formChoose(TARGET(), id, "add");
  ctl.formStep(TARGET(), -1);
  ctl.formStep(TARGET(), -1);
  ctl.formWriting(TARGET(), true);
  ctl.setFormDraft(TARGET(), "memory-two", "my replacement");
  await ctl.formSubmit(TARGET());
  assert.match(ctl.snapshot().notice?.text ?? "", /Use this.*memory-two/);
  assert.deepEqual(sentAnswers(calls), [], "the earlier choice is not sent over the unapplied wording");

  ctl.setFormDraft(TARGET(), "memory-two", "");
  await ctl.formSubmit(TARGET());
  await settle();
  assert.equal(sentAnswers(calls).length, 1, "a cleared field is not an edit in progress");
});

test("Applying typed wording sends it; choosing an option drops wording that was never applied", async () => {
  const one = formHarness();
  one.ctl.setShown(true);
  await settle();
  for (const id of ["memory-one", "memory-two", "memory-three"]) one.ctl.formChoose(TARGET(), id, "add");
  one.ctl.setFormDraft(TARGET(), "memory-two", "my replacement");
  await one.ctl.formRewrite(TARGET(), "memory-two", "my replacement");
  await one.ctl.formSubmit(TARGET());
  await settle();
  assert.deepEqual(sentAnswers(one.calls)[0].answers[1], { decisionId: "memory-two", text: "my replacement" });

  const two = formHarness();
  two.ctl.setShown(true);
  await settle();
  for (const id of ["memory-one", "memory-two", "memory-three"]) two.ctl.formChoose(TARGET(), id, "add");
  two.ctl.setFormDraft(TARGET(), "memory-two", "abandoned");
  two.ctl.formChoose(TARGET(), "memory-two", "skip");
  await two.ctl.formSubmit(TARGET());
  await settle();
  assert.deepEqual(sentAnswers(two.calls)[0].answers[1], { decisionId: "memory-two", option: "skip" });
});

test("A blank rewrite is refused; Dismiss sends only a dismissal", async () => {
  const { ctl, calls } = formHarness();
  ctl.setShown(true);
  await settle();
  await ctl.formRewrite(TARGET(), "memory-one", "   ");
  assert.equal(ctl.snapshot().notice?.text, "Write your wording first.");
  assert.equal(ctl.snapshot().forms?.get("rf")?.answers.size ?? 0, 0);
  ctl.formChoose(TARGET(), "memory-one", "add");
  await ctl.formDismiss(TARGET());
  await settle();
  assert.deepEqual(sentAnswers(calls), [{ action: "dismiss_decisions", taskId: "retro", reviewId: "rf", revisionHash: "h1" }]);
});

test("A form revised since it was read starts over, and an answer for the old version is not sent", async () => {
  const { ctl, calls, state, fire } = formHarness();
  ctl.setShown(true);
  await settle();
  ctl.formChoose(TARGET(), "memory-one", "add");
  state.form = FORM("h2");
  await fire();
  assert.equal(ctl.snapshot().forms?.has("rf"), false, "the old answers were for other words");
  await ctl.formSubmit(TARGET("h1"));
  assert.deepEqual(sentAnswers(calls), []);
  assert.match(ctl.snapshot().notice?.text ?? "", /no longer waiting as you read it/);
});

test("A daemon that refuses the answer keeps the progress for another try", async () => {
  const { ctl } = formHarness({ answer: async () => ({ kind: "error", status: 409, message: "this review was already settled" }) });
  ctl.setShown(true);
  await settle();
  for (const id of ["memory-one", "memory-two", "memory-three"]) ctl.formChoose(TARGET(), id, "add");
  await ctl.formSubmit(TARGET());
  assert.equal(ctl.snapshot().forms?.get("rf")?.answers.size, 3);
  assert.equal(ctl.snapshot().notice?.tone, "error");
});

test("refresh reads the list now, as after a pane action, and does nothing while the pane is hidden", async () => {
  const { ctl, calls } = harness();
  ctl.refresh();
  await settle();
  assert.deepEqual(calls, [], "a hidden pane reads nothing");
  ctl.setShown(true);
  await settle();
  const before = calls.filter((call) => call === "inbox").length;
  ctl.refresh();
  await settle();
  assert.equal(calls.filter((call) => call === "inbox").length, before + 1, "one more list read, without waiting for the poll");
});

test("refresh starts a read even while an earlier poll is still in flight", async () => {
  let release: () => void = () => undefined;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  const { ctl } = harness({
    inbox: async () => {
      reads += 1;
      if (reads === 1) await slow;
      return ok(inbox([item({ taskId: "a" })]));
    },
  });
  ctl.setShown(true);
  await settle();
  assert.equal(reads, 1, "the first poll is waiting on the daemon");
  ctl.refresh();
  await settle();
  assert.equal(reads, 2, "the refresh read does not wait for the stale poll");
  release();
  await settle();
});

const SEVERAL = { ...QUESTION, options: ["Docs", "Tests", "Build"], multiSelect: true as const, dashboardOnly: true };

/** The inbox the daemon sends with one-press shortcuts on, holding one question that takes several options. */
function severalAsked() {
  return asking({
    inbox: async () => ok({ ...inbox([item({ taskId: "ask", title: "auth-docs", state: "waiting", pending: SEVERAL })], ["ask"]), keyboardShortcuts: true, onePressShortcuts: true }),
  });
}

test("Picked options are sent together, and picking again clears one", async () => {
  const { ctl, calls } = severalAsked();
  ctl.setShown(true);
  await settle();
  assert.equal(ctl.snapshot().shortcuts?.onePress, true);

  await ctl.answer({ taskId: "ask", reviewId: "r1" }, { options: [] });
  assert.equal(ctl.snapshot().notice?.text, "Pick an option or write an answer first.");
  for (const option of ["Docs", "Tests", "Docs"]) ctl.togglePick("r1", option);
  assert.deepEqual([...(ctl.snapshot().picks?.get("r1") ?? [])], ["Tests"]);
  await ctl.answer({ taskId: "ask", reviewId: "r1" }, { options: ["Tests"], text: "  " });
  await settle();
  assert.deepEqual(answers(calls), [{ action: "answer", taskId: "ask", reviewId: "r1", options: ["Tests"] }]);
});

test("The preview turning at a list read tells the mod once, so its command list follows", async () => {
  let onePress = true;
  let changes = 0;
  const { ctl, fire } = harness({
    inbox: async () => ok({ ...inbox([item({ taskId: "a" })]), keyboardShortcuts: true, ...(onePress ? { onePressShortcuts: true as const } : {}) }),
    modeChanged: () => void changes++,
  });
  ctl.setShown(true);
  await settle();
  assert.equal(changes, 1, "on is a change from the unknown start");
  await fire();
  assert.equal(changes, 1, "a read that agrees says nothing");
  onePress = false;
  await fire();
  assert.equal(changes, 2);
});

test("Send picks takes what is typed in the field with it", async () => {
  const { ctl, calls } = severalAsked();
  ctl.setShown(true);
  await settle();
  ctl.togglePick("r1", "Tests");
  ctl.setAnswerDraft("r1", "only the unit ones");
  // The button names the picks and no text, as the pane presses it.
  await ctl.answer({ taskId: "ask", reviewId: "r1" }, { options: ["Tests"] });
  await settle();
  assert.deepEqual(answers(calls), [{ action: "answer", taskId: "ask", reviewId: "r1", options: ["Tests"], text: "only the unit ones" }]);
});

test("Opening the Inbox screen selects its tab and reads the list; Sessions leaves it", async () => {
  const { ctl } = severalAsked();
  ctl.setShown(true);
  await settle();
  const sections = await ctl.openScreen("inbox");
  assert.equal(ctl.snapshot().tab, "needs-you");
  assert.deepEqual(sections?.needsYou.map((i) => i.taskId), ["ask"]);
  await ctl.openScreen("sessions");
  assert.equal(ctl.snapshot().tab, "sessions");
  ctl.selectTab("backlog");
  await ctl.openScreen("sessions");
  assert.equal(ctl.snapshot().tab, "backlog", "Sessions keeps the tab of its own that was up");
});

test("The one-press answer is the newest read's, and off takes it away", async () => {
  const { ctl } = severalAsked();
  assert.equal(ctl.onePress(), false, "nothing has answered yet");
  ctl.setShown(true);
  await settle();
  assert.equal(ctl.onePress(), true);
  ctl.setShortcuts(true, false);
  assert.equal(ctl.onePress(), false);
  ctl.setShortcuts(true, true);
  ctl.setShortcuts(false, true);
  assert.equal(ctl.onePress(), false, "it is nothing without Headless mode");
});
