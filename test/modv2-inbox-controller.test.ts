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
