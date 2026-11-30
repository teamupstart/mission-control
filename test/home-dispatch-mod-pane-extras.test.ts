// Headless mode, round 2: the Workflows and Residents tabs and chat inside Needs you, all behind the
// `headless-pane-extras` preview. They run against the fake host and fake daemon; no engine and no
// model tokens are involved.
import assert from "node:assert/strict";
import test from "node:test";
import { createModCore } from "../src/mod/core.ts";
import { CHAT_POLL_MS, createPaneController } from "../src/mod/pane/controller.ts";
import type { HomeDispatchResident } from "../src/shared/home-dispatch.ts";
import { FAKE_SESSION_ID, createFakeDaemon, createFakeModHost } from "./helpers/home-dispatch-fakes.ts";
import { BLOCKED, FACTS, NOW, PLAN, QUESTION, RUNNING, all, inboxOf, rig } from "./helpers/pane-rig.ts";

const resident = (partial: Partial<HomeDispatchResident> = {}): HomeDispatchResident => ({
  runId: "run-1", taskId: "mc-r001", name: "Agent Shepherd", builtIn: true, repos: 1, loopState: "working",
  needsYou: false, iteration: 3, nextWakeAt: null, pauseReason: null, wakeReason: null, runRequestedAt: null,
  contextPercent: 40, costUsd: 1.5, ...partial,
});

const message = (id: string, role: "user" | "assistant", text: string) => ({ id, role, text, tools: [], ts: NOW });

test("Workflows: each run's name, stage rail, checks, reviewers and blocked reason, from the inbox", async () => {
  const r = await rig([BLOCKED, RUNNING], { extras: true });
  r.draw();
  await r.fake.press("w Workflows");
  const view = r.draw();
  assert.equal(view.tab, "workflows");
  const t = all(view);
  assert.match(t, /Workflows · 1/);
  assert.match(t, /ship v1 +migration run +blocked/);
  assert.match(t, /start ✓ > work ✓ > review ✗ > pr ◌ > merge ◌/);
  assert.match(t, /lint ✓ +tests ✗/);
  assert.match(t, /✗ codex-review · gpt-5 +failed · 11m/);
  assert.match(t, /Run codex login\./);
  assert.match(t, /✗ A reviewer is signed out\./);
  assert.match(t, /i needs you · t tasks · r residents/);
  // The workflow name takes the workflow role; the blocked reason takes the blocked role.
  const roles = new Map(view.nodes!.flatMap((n) => (n.kind === "text" ? n.line.spans.map((s) => [s.text, s.role] as const) : [])));
  assert.equal(roles.get("ship v1"), "workflow");
  assert.equal(roles.get("  ✗ A reviewer is signed out."), "blocked");
  assert.doesNotMatch(t, /mc-b/);
});

test("Workflows with no run says so", async () => {
  const r = await rig([RUNNING], { extras: true });
  r.draw();
  await r.fake.press("w Workflows");
  assert.match(all(r.draw()), /No workflow is running\./);
});

test("Residents: each loop's state, with Run now and Pause or Resume, over /dispatch/residents", async () => {
  const r = await rig([QUESTION], { extras: true });
  let list = [resident(), resident({ runId: "run-2", name: "Bug Fix Inspector", loopState: "paused", pauseReason: "over budget", costUsd: 0.2 }), resident({ runId: "run-3", name: "Review Bot", needsYou: true, loopState: "waiting" })];
  r.daemon.override("GET /dispatch/residents", () => ({ body: { residents: list } }));
  const calls: string[] = [];
  r.daemon.override("POST /dispatch/residents/:runId/:action", (request) => {
    calls.push(`${request.params.runId}/${request.params.action}`);
    return { body: {} };
  });
  r.draw();
  await r.fake.press("r Residents");
  await r.ctl.tick();
  const view = r.draw();
  assert.equal(view.tab, "residents");
  const t = all(view);
  assert.match(t, /Residents · 3/);
  assert.match(t, /● Agent Shepherd working\]  ctx 40% · \$1\.50/);
  assert.match(t, /◌ Bug Fix Inspector paused\]/);
  assert.match(t, /▲ Review Bot waiting on you\]/);
  // The first resident is open: Run now and Pause.
  assert.deepEqual(view.buttons.filter((b) => b.group === "action").map((b) => [b.label, b.hotkey]), [["n Run now", "n"], ["p Pause", "p"]]);
  await r.fake.press("p Pause");
  assert.deepEqual(calls, ["run-1/pause"]);
  assert.match(all(r.draw()), /✓ Agent Shepherd: paused\./);

  // Focus on the paused resident offers Resume instead.
  r.ctl.focusKey("resident:run-2");
  assert.equal(r.ctl.view().residentRun, "run-2");
  const paused = r.draw();
  assert.match(all(paused), /paused: over budget/);
  assert.deepEqual(paused.buttons.filter((b) => b.group === "action").map((b) => b.label), ["n Run now", "p Resume"]);
  await r.fake.press("p Resume");
  await r.fake.press("n Run now");
  assert.deepEqual(calls, ["run-1/pause", "run-2/resume", "run-2/run-now"]);
});

test("Residents says so when the route is not available yet, and never claims it has none", async () => {
  const r = await rig([QUESTION], { extras: true });
  r.daemon.override("GET /dispatch/residents", () => ({ status: 501, body: { error: "not implemented", feature: "headless-mode" } }));
  r.draw();
  await r.fake.press("r Residents");
  await r.ctl.tick();
  assert.match(all(r.draw()), /Residents are not available from this Mission Control yet\./);
  assert.doesNotMatch(all(r.draw()), /No residents are running\./);
  r.daemon.override("GET /dispatch/residents", () => ({ body: { residents: [] } }));
  await r.ctl.tick();
  assert.match(all(r.draw()), /No residents are running\./);
});

test("chat: the header names the worker, the question stays pinned on top, and b Back always returns to the list", async () => {
  const r = await rig([QUESTION], { extras: true });
  const sent: unknown[] = [];
  let transcript = [message("m1", "assistant", "I found two loggers.")];
  r.daemon.override("GET /dispatch/tasks/:taskId/transcript", (request) => ({
    body: { sessionId: "w1", messages: transcript, next: transcript.length, canMessage: true, state: "waiting", elapsedMs: 1000, costUsd: 0.1, subagents: [] },
    // The route is asked for what is new after the cursor.
    ...(request.query?.since === undefined ? {} : {}),
  }));
  r.daemon.override("POST /dispatch/tasks/:taskId/send", (request) => {
    sent.push([request.params.taskId, request.body]);
    return { body: { ok: true, at: NOW } };
  });
  r.draw();
  assert.ok(r.draw().buttons.some((b) => b.label === "c chat" && b.hotkey === "c"));
  await r.fake.press("c chat");
  await new Promise((resolve) => setImmediate(resolve));
  const view = r.draw();
  const t = all(view);
  assert.equal(r.ctl.chatOpen(), true);
  assert.match(t, /Chat with logging cleanup "Granite"/);
  assert.match(t, /▲ Keep or delete the old logger\?/);
  assert.match(t, /1 Keep +2 Delete/);
  assert.match(t, /worker +I found two loggers\./);
  assert.match(view.text.at(-1)!, /Enter send · b back · Esc back/);
  assert.ok(view.buttons.some((b) => b.label === "b Back" && b.hotkey === "b"), "Back is always visible");
  assert.ok(view.nodes!.findIndex((n) => n.kind === "text" && n.line.spans.some((s) => s.text.startsWith("▲ ") )) < view.nodes!.findIndex((n) => n.kind === "input"), "the question sits above the message field");

  // The person's words go to the worker unchanged.
  const field = view.inputs![0]!;
  assert.equal(field.placeholder, "Message the worker");
  await field.onSubmit("  Keep it, but rename it.\n  ");
  // Word for word, whitespace included: the pane does not edit what the person said.
  assert.deepEqual(sent, [["mc-q", { sessionId: FAKE_SESSION_ID, text: "  Keep it, but rename it.\n  " }]]);
  assert.match(all(r.draw()), /✓ Sent to "logging cleanup"\./);
  assert.equal(r.ctl.view().draft, "");

  // New messages arrive on the poll.
  transcript = [message("m2", "user", "Keep it, but rename it."), message("m3", "assistant", "Done.")];
  await r.fake.advance(CHAT_POLL_MS);
  assert.match(all(r.draw()), /worker +Done\./);

  await r.fake.press("b Back");
  assert.equal(r.ctl.chatOpen(), false);
  assert.match(all(r.draw()), /Keep or delete the old logger\?/);
  assert.deepEqual(r.focused.at(-1), "row:mc-q", "focus returns to the row the chat came from");
  assert.equal(r.fake.activeClocks() >= 0, true);
});

test("Esc closes the pane only while a chat is open, and returns to the list with the draft kept", async () => {
  const r = await rig([QUESTION], { extras: true });
  const states: boolean[] = [];
  // The rig's controller has no engine; give it the escape switch the adapter wires.
  const ctl = createPaneController({
    host: r.fake.host, sessionId: "s", cwd: "/r", getInbox: () => r.core.inbox(), refresh: async () => {}, redraw: () => {},
    escapeCloses: (on) => void states.push(on),
  });
  ctl.setExtras(true);
  ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(states, [true]);
  ctl.setDraft("keep me");
  ctl.leaveChat();
  assert.deepEqual(states, [true, false]);
  ctl.openChat("mc-q");
  assert.equal(ctl.view().draft, "keep me");
});

test("chat: Esc is best effort, and leaving by Esc or Back never loses the draft", async () => {
  const r = await rig([QUESTION, PLAN], { extras: true });
  r.draw();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  r.draw().inputs![0]!.onInput("half a message");
  assert.equal(r.ctl.chatOpen(), true);
  // The `ui.close` hook calls this when Esc closes the pane in chat: the close is refused and the list is back.
  r.ctl.leaveChat();
  assert.equal(r.ctl.chatOpen(), false);
  assert.match(all(r.draw()), /Keep or delete the old logger\?/);
  // Reopening the same chat restores what was typed, and another worker's chat starts clean.
  r.ctl.openChat("mc-q");
  assert.equal(r.ctl.view().draft, "half a message");
  r.ctl.leaveChat();
  r.ctl.openChat("mc-p");
  assert.equal(r.ctl.view().draft, "");
  // Switching tabs from chat leaves it too, with the draft kept.
  r.draw().inputs![0]!.onInput("about the plan");
  r.ctl.selectTab("tasks");
  assert.equal(r.ctl.chatOpen(), false);
  r.ctl.selectTab("needs-you");
  r.ctl.openChat("mc-p");
  assert.equal(r.ctl.view().draft, "about the plan");
});

test("chat: a refused or unavailable send keeps the draft and says nothing was sent", async () => {
  const r = await rig([QUESTION], { extras: true });
  r.draw();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  r.daemon.override("POST /dispatch/tasks/:taskId/send", () => ({ status: 409, body: { error: "the worker is not taking messages" } }));
  r.draw().inputs![0]!.onInput("hello");
  await r.draw().inputs![0]!.onSubmit("hello");
  assert.match(all(r.draw()), /✗ the worker is not taking messages Nothing was sent\./);
  assert.equal(r.ctl.view().draft, "hello");
  r.daemon.override("POST /dispatch/tasks/:taskId/send", () => ({ status: 501, body: { error: "not implemented" } }));
  await r.draw().inputs![0]!.onSubmit("hello");
  assert.match(all(r.draw()), /✗ Chat is not available from this Mission Control yet\. Nothing was sent\./);
  assert.equal(r.ctl.view().draft, "hello");
  await r.draw().inputs![0]!.onSubmit("   ");
  assert.match(all(r.draw()), /✗ Write a message first\./);
});

test("chat: a transcript route that is not there says so and Back still works", async () => {
  const r = await rig([QUESTION], { extras: true });
  r.daemon.override("GET /dispatch/tasks/:taskId/transcript", () => ({ status: 501, body: { error: "not implemented" } }));
  r.draw();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  const view = r.draw();
  assert.match(all(view), /Chat is not available from this Mission Control yet\./);
  await r.fake.press("b Back");
  assert.equal(r.ctl.chatOpen(), false);
});

test("chat and the extra tabs are not offered without the preview, and cannot be opened", async () => {
  const r = await rig([QUESTION]);
  const view = r.draw();
  assert.ok(!view.buttons.some((b) => b.label === "c chat"));
  assert.doesNotMatch(view.text.at(-1)!, /chat/);
  r.ctl.openChat("mc-q");
  assert.equal(r.ctl.chatOpen(), false);
  r.ctl.selectTab("residents");
  assert.equal(r.ctl.view().tab, "needs-you");
});

test("turning the preview off with a chat open closes it, keeps the draft and returns to Needs you", async () => {
  const r = await rig([QUESTION], { extras: true });
  r.draw();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  r.draw().inputs![0]!.onInput("unsent");
  r.ctl.setExtras(false);
  assert.equal(r.ctl.chatOpen(), false);
  assert.equal(r.ctl.view().tab, "needs-you");
  r.ctl.setExtras(true);
  r.ctl.openChat("mc-q");
  assert.equal(r.ctl.view().draft, "unsent");
});

test("the core follows the daemon's pane-extras capability each poll, and tells the pane once per change", async () => {
  let extras = false;
  const health = () => ({ body: { ok: true, service: "mission-control", version: "2.3.0", pid: 0, capabilities: ["home-dispatch-v1", ...(extras ? ["home-dispatch-pane-extras-v1"] : [])] } });
  const daemon = createFakeDaemon({ routes: { "GET /api/health": health, "GET /dispatch/inbox": () => ({ body: inboxOf([QUESTION]) }) } });
  const fake = createFakeModHost({ daemon });
  const seen: boolean[] = [];
  const core = createModCore(fake.host, FACTS, { onExtras: (on) => seen.push(on) });
  await core.start();
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, [], "off at start: nothing to tell");
  extras = true;
  await core.tick();
  await settle();
  await core.tick();
  await settle();
  assert.deepEqual(seen, [true]);
  extras = false;
  await core.tick();
  await settle();
  assert.deepEqual(seen, [true, false]);
});

test("a send that completes after the person moved to another chat clears nothing of what they are typing", async () => {
  const r = await rig([QUESTION, PLAN], { extras: true });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  r.daemon.override("POST /dispatch/tasks/:taskId/send", async () => { await held; return { body: { ok: true, at: NOW } }; });
  r.draw();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  const sending = r.draw().inputs![0]!.onSubmit("hello to A");
  // While A's send is in flight the person goes back, opens another worker's chat and starts typing.
  r.ctl.leaveChat();
  r.ctl.openChat("mc-p");
  await new Promise((resolve) => setImmediate(resolve));
  r.ctl.setDraft("half a message for B");
  release();
  await sending;
  assert.equal(r.ctl.view().draft, "half a message for B", "B's draft survives A's completion");
  assert.equal(r.ctl.view().chat?.taskId, "mc-p");
  // A's sent text is not left behind as an unsent draft either.
  r.ctl.leaveChat();
  r.ctl.openChat("mc-q");
  assert.equal(r.ctl.view().draft, "");
  // And the plain case still clears: a send that completes in its own chat empties its field.
  r.daemon.override("POST /dispatch/tasks/:taskId/send", () => ({ body: { ok: true, at: NOW } }));
  r.ctl.setDraft("again");
  await r.ctl.sendChat("again");
  assert.equal(r.ctl.view().draft, "");
  // Typing more after sending, before the answer returns, is kept.
  let release2!: () => void;
  const held2 = new Promise<void>((resolve) => { release2 = resolve; });
  r.daemon.override("POST /dispatch/tasks/:taskId/send", async () => { await held2; return { body: { ok: true, at: NOW } }; });
  r.ctl.setDraft("first");
  const second = r.ctl.sendChat("first");
  r.ctl.setDraft("first and then more");
  release2();
  await second;
  assert.equal(r.ctl.view().draft, "first and then more");
});

test("a turn the daemon returns twice across the offset boundary is shown once", async () => {
  const r = await rig([QUESTION], { extras: true });
  const turn = (id: string, text: string) => ({ id, role: "assistant", text, tools: [], ts: NOW });
  let messages = [turn("m1", "one")];
  r.daemon.override("GET /dispatch/tasks/:taskId/transcript", () => ({
    body: { sessionId: "w", messages, next: 1, canMessage: true, state: "waiting", elapsedMs: 1, costUsd: null, subagents: [] },
  }));
  r.draw();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  // The next read repeats m1 (it landed during the read that produced the offset) and adds m2.
  messages = [turn("m1", "one"), turn("m2", "two")];
  await r.fake.advance(CHAT_POLL_MS);
  // And once more, with nothing new.
  await r.fake.advance(CHAT_POLL_MS);
  assert.deepEqual(r.ctl.view().chat!.messages.map((m) => m.id), ["m1", "m2"]);
  const shown = all(r.draw()).split("\n").filter((line) => /worker +(one|two)/.test(line));
  assert.equal(shown.length, 2);
});

test("a chat opened while another chat's read is still pending loads on its own", async () => {
  const r = await rig([QUESTION, PLAN], { extras: true });
  const turn = { id: "b1", role: "assistant", text: "hello from B", tools: [], ts: NOW };
  r.daemon.override("GET /dispatch/tasks/:taskId/transcript", async (request) => {
    // Chat A's read never answers; B's does.
    if (request.params.taskId === "mc-q") return new Promise<never>(() => undefined);
    return { body: { sessionId: "w", messages: [turn], next: 1, canMessage: true, state: "waiting", elapsedMs: 1, costUsd: null, subagents: [] } };
  });
  r.draw();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.ctl.view().chat?.load, "loading");
  r.ctl.leaveChat();
  r.ctl.openChat("mc-p");
  for (let i = 0; i < 5 && r.ctl.view().chat?.load !== "ok"; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.ctl.view().chat?.taskId, "mc-p");
  assert.equal(r.ctl.view().chat?.load, "ok");
  assert.match(all(r.draw()), /worker +hello from B/);
});

const HEALTH = (extras: boolean) => ({ body: { ok: true, service: "mission-control", version: "2.3.0", pid: 0, capabilities: ["home-dispatch-v1", ...(extras ? ["home-dispatch-pane-extras-v1"] : [])] } });

test("a health read that fails keeps the preview and the open chat; only a reply that says it is off closes them", async () => {
  const r = await rig([QUESTION], { extras: true });
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const watcher = createModCore(r.fake.host, FACTS, { onExtras: (on) => r.ctl.setExtras(on) });
  r.daemon.override("GET /api/health", () => HEALTH(true));
  await watcher.start();
  await settle();
  r.draw();
  r.ctl.openChat("mc-q");
  await settle();
  r.ctl.setDraft("unsent words");
  assert.equal(r.ctl.chatOpen(), true);

  // The health read fails three ways while the inbox keeps answering: the chat and the tabs stay.
  for (const failing of [() => ({ status: 500, body: { error: "boom" } }), () => ({ raw: "not json", contentType: "text/plain" }), () => ({ body: { hello: "world" } })]) {
    r.daemon.override("GET /api/health", failing as never);
    await watcher.tick();
    await settle();
    assert.equal(r.ctl.extras(), true);
    assert.equal(r.ctl.chatOpen(), true);
    assert.equal(r.ctl.view().draft, "unsent words");
  }
  // A real answer that the preview is off does close it, and keeps the draft.
  r.daemon.override("GET /api/health", () => HEALTH(false));
  await watcher.tick();
  await settle();
  assert.equal(r.ctl.extras(), false);
  assert.equal(r.ctl.chatOpen(), false);
  r.daemon.override("GET /api/health", () => HEALTH(true));
  await watcher.tick();
  await settle();
  r.ctl.openChat("mc-q");
  assert.equal(r.ctl.view().draft, "unsent words");
});

test("a chat that cannot open never shows a task id", async () => {
  const r = await rig([QUESTION], { extras: true });
  r.daemon.override("GET /dispatch/tasks/:taskId/transcript", () => ({ status: 409, body: { error: "no live session for mc-q" } }));
  r.daemon.override("POST /dispatch/tasks/:taskId/send", () => ({ status: 409, body: { error: "mc-q cannot take a message now" } }));
  r.draw();
  r.ctl.openChat("mc-q");
  await settle2();
  const opened = all(r.draw());
  assert.match(opened, /no live session for this worker/);
  assert.doesNotMatch(opened, /mc-q/);
  r.ctl.setDraft("hi");
  await r.ctl.sendChat("hi");
  const sent = all(r.draw());
  assert.match(sent, /this worker cannot take a message now/);
  assert.doesNotMatch(sent, /mc-q/);
});
const settle2 = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("an older Residents read that arrives late does not replace a newer one", async () => {
  const r = await rig([QUESTION], { extras: true });
  const run = (loopState: "working" | "paused") => ({
    runId: "run-1", taskId: "t1", name: "Agent Shepherd", builtIn: true, repos: 1, loopState, needsYou: false, iteration: 1,
    nextWakeAt: null, pauseReason: null, wakeReason: null, runRequestedAt: null, contextPercent: null, costUsd: null,
  });
  let releaseOld!: () => void;
  const oldHeld = new Promise<void>((resolve) => { releaseOld = resolve; });
  let call = 0;
  r.daemon.override("GET /dispatch/residents", async () => {
    call += 1;
    // The first read is slow and carries the old state; the second is quick and carries the new one.
    if (call === 1) { await oldHeld; return { body: { residents: [run("working")] } }; }
    return { body: { residents: [run("paused")] } };
  });
  r.draw();
  r.ctl.selectTab("residents");
  await settle2();
  await r.ctl.tick();
  assert.equal(r.ctl.view().residents.list[0]?.loopState, "paused");
  releaseOld();
  await settle2();
  await settle2();
  assert.equal(r.ctl.view().residents.list[0]?.loopState, "paused", "the late, older answer was dropped");
  assert.deepEqual(r.draw().buttons.filter((b) => b.group === "action").map((b) => b.label), ["n Run now", "p Resume"]);
});

test("a send still in flight to one worker does not swallow a message to another, and one worker is not sent the same message twice", async () => {
  const r = await rig([QUESTION, PLAN], { extras: true });
  const delivered: [string, string][] = [];
  let releaseA!: () => void;
  const heldA = new Promise<void>((resolve) => { releaseA = resolve; });
  r.daemon.override("POST /dispatch/tasks/:taskId/send", async (request) => {
    const body = request.body as { text: string };
    delivered.push([request.params.taskId!, body.text]);
    if (request.params.taskId === "mc-q") await heldA;
    return { body: { ok: true, at: NOW } };
  });
  r.draw();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  const toA = r.ctl.sendChat("for A");
  // A second press to the same worker while its send is pending is not sent again.
  await r.ctl.sendChat("for A");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(delivered, [["mc-q", "for A"]]);

  // The person goes to another worker and messages it while A's send is still pending.
  r.ctl.leaveChat();
  r.ctl.openChat("mc-p");
  await new Promise((resolve) => setImmediate(resolve));
  r.ctl.setDraft("for B");
  await r.ctl.sendChat("for B");
  assert.deepEqual(delivered, [["mc-q", "for A"], ["mc-p", "for B"]], "B's message was delivered while A's was held");
  assert.equal(r.ctl.view().draft, "", "B's field cleared when B's own send completed");
  assert.match(all(r.draw()), /Sent to /);

  releaseA();
  await toA;
  // And A is free to be messaged again once its send has returned.
  r.ctl.leaveChat();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  await r.ctl.sendChat("for A again");
  assert.equal(delivered.at(-1)!.join("|"), "mc-q|for A again");
});

test("a different message to a worker whose last send is still pending is refused out loud, with the draft kept", async () => {
  const r = await rig([QUESTION], { extras: true });
  const delivered: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  r.daemon.override("POST /dispatch/tasks/:taskId/send", async (request) => {
    delivered.push((request.body as { text: string }).text);
    await held;
    return { body: { ok: true, at: NOW } };
  });
  r.draw();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  const first = r.ctl.sendChat("first message");
  // Out and back in, then a different message while the first is still pending.
  r.ctl.leaveChat();
  r.ctl.openChat("mc-q");
  await new Promise((resolve) => setImmediate(resolve));
  r.ctl.setDraft("a different message");
  await r.ctl.sendChat("a different message");
  assert.deepEqual(delivered, ["first message"], "nothing more was sent");
  assert.match(all(r.draw()), /✗ The last message to this worker is still being sent\. Send this one again in a moment\./);
  assert.equal(r.ctl.view().draft, "a different message", "what was typed is kept");
  assert.doesNotMatch(all(r.draw()), /mc-q/);
  // The same words again are one message, with no complaint.
  const before = r.ctl.view().notice;
  await r.ctl.sendChat("first message");
  assert.deepEqual(delivered, ["first message"]);
  assert.equal(r.ctl.view().notice, before);
  release();
  await first;
  // Once it has gone, the different message sends.
  await r.ctl.sendChat("a different message");
  assert.deepEqual(delivered, ["first message", "a different message"]);
});

test("Residents says how many more there are when the list is longer than the pane shows", async () => {
  const r = await rig([QUESTION], { extras: true });
  const many = Array.from({ length: 9 }, (_, i) => ({
    runId: "run-" + i, taskId: "t" + i, name: "Resident " + i, builtIn: false, repos: 1, loopState: "waiting" as const, needsYou: false,
    iteration: 1, nextWakeAt: null, pauseReason: null, wakeReason: null, runRequestedAt: null, contextPercent: null, costUsd: null,
  }));
  r.daemon.override("GET /dispatch/residents", () => ({ body: { residents: many } }));
  r.draw();
  r.ctl.selectTab("residents");
  await r.ctl.tick();
  // Inline shows the budget plus two (six), and says so for the other three.
  const inline = r.draw("inline", 100);
  assert.equal(inline.buttons.filter((b) => b.group === "row").length, 6);
  assert.match(all(inline), /\+3 more in the dashboard/);
  // Docked there is room for all nine and no summary.
  const dock = r.draw("dock", 140);
  assert.equal(dock.buttons.filter((b) => b.group === "row").length, 9);
  assert.doesNotMatch(all(dock), /more in the dashboard/);
});

test("the Residents ring starts on the open resident, not the first", async () => {
  const r = await rig([QUESTION], { extras: true });
  const many = [0, 1, 2].map((i) => ({
    runId: "run-" + i, taskId: "t" + i, name: "Resident " + i, builtIn: false, repos: 1, loopState: "waiting" as const, needsYou: false,
    iteration: 1, nextWakeAt: null, pauseReason: null, wakeReason: null, runRequestedAt: null, contextPercent: null, costUsd: null,
  }));
  r.daemon.override("GET /dispatch/residents", () => ({ body: { residents: many } }));
  r.draw();
  r.ctl.selectTab("residents");
  await r.ctl.tick();
  r.draw();
  r.ctl.focusKey("resident:run-2");
  const focused = r.draw().buttons.filter((b) => b.autoFocus).map((b) => b.key);
  assert.deepEqual(focused, ["resident:run-2"]);
});
