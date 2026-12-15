import assert from "node:assert/strict";
import test from "node:test";

import { panelMods } from "../src/server/herdr-panels/mods.ts";
import { PANEL_MODS, SHARED } from "../src/server/herdr-panels/names.ts";
import { asKind, daemonsJson, failed, json, loadPanel, need, profile, settle, treeOf, type ExecHandler, type Panel } from "./helpers/herdr-panels-harness.ts";

const inbox = panelMods().find((m) => m.name === PANEL_MODS.inbox)!;

const PLAN = asKind("plan", { reviewId: "rv-plan", question: "Review the plan" });
const REVIEW = asKind("review", { reviewId: "rv-review" });
const DASH = need({ taskId: "t-dash", link: "/?plan=p1", request: { ...asKind("dashboard").request, reviewId: "rv-dash", question: "Decide in the dashboard", summary: "Only the dashboard settles this." } });

/** The Inbox over a tree the Status mod would have written for prod. */
async function open(needs: unknown[], options: { exec?: ExecHandler; cwd?: string | null; groups?: unknown[]; daemon?: string; state?: Record<string, unknown> } = {}) {
  const shared = new Map<string, unknown>([
    [SHARED.daemon, options.daemon ?? "prod"],
    [SHARED.tree, options.state ?? { daemon: "prod", tree: treeOf(needs, options.groups ?? []), error: null, at: 1 }],
  ]);
  const p = loadPanel(inbox, {
    daemons: daemonsJson(profile("prod"), profile("dev")),
    shared,
    cwd: options.cwd ?? null,
    exec: options.exec ?? ((argv) => (argv.path.startsWith("/dispatch/herdr/requests/") ? json({ title: "Plan", text: "# The plan\n\nDo it." }) : json({ id: "receipt-1" }))),
  });
  await settle();
  p.tick();
  await settle();
  p.render();
  return p;
}

const answers = (p: Panel) => p.requests.filter((request) => request.path === "/dispatch/herdr/answers").map((request) => request.body as { key: string; answer: Record<string, unknown> });
const key = (stroke: string) => ({ keystroke: stroke });
const press = (p: Panel, stroke: string) => p.keyHandlers[0]!(key(stroke), p.cx);

test("this repository's requests come first, each group oldest first as the daemon sent them, and every other one still shows", () => {
  const { helpers } = loadPanel(inbox);
  const needs = [
    need({ taskId: "old-b", repoRoot: "/w/b" }), need({ taskId: "old-a", repoRoot: "/w/a" }),
    need({ taskId: "none", repoRoot: null }), need({ taskId: "new-a", repoRoot: "/w/a" }),
  ];
  const ids = (list: Array<{ taskId: string }>) => list.map((n) => n.taskId);
  assert.deepEqual(ids(helpers.orderNeeds(needs, "/w/a/src")), ["old-a", "new-a", "old-b", "none"]);
  assert.deepEqual(ids(helpers.orderNeeds(needs, null)), ["old-b", "old-a", "none", "new-a"], "no focused space leaves the daemon's order");
  assert.deepEqual(ids(helpers.orderNeeds(needs, "/w/ab")), ["old-b", "old-a", "none", "new-a"], "a folder beside the root is not in it");
});

test("the key map: digits pick options, a approves, Enter sends, arrows move", () => {
  const { helpers } = loadPanel(inbox);
  const question = need();
  assert.deepEqual(helpers.keyAction("1", false, question), { type: "option", option: "Redis" });
  assert.deepEqual(helpers.keyAction("2", false, question), { type: "option", option: "Postgres" });
  assert.equal(helpers.keyAction("3", false, question), null, "there is no third option");
  assert.equal(helpers.keyAction("0", false, question), null);
  assert.equal(helpers.keyAction("a", false, question), null, "a question has nothing to approve");
  assert.deepEqual(helpers.keyAction("enter", false, question), { type: "send" });
  assert.deepEqual(helpers.keyAction("a", false, PLAN), { type: "approve" });
  assert.deepEqual(helpers.keyAction("a", false, REVIEW), { type: "approve" });
  assert.equal(helpers.keyAction("a", false, asKind("plan", { revisionHash: null })), null, "no revision, no approval");
  assert.equal(helpers.keyAction("1", false, PLAN), null, "a plan has no numbered options");
  assert.equal(helpers.keyAction("enter", false, DASH), null);
  assert.deepEqual(helpers.keyAction("up", false, null), { type: "move", delta: -1 });
  assert.deepEqual(helpers.keyAction("down", false, question), { type: "move", delta: 1 });
  assert.equal(helpers.keyAction("cmd-a", false, PLAN), null, "a chord is not the key");
  assert.equal(helpers.keyAction("shift-1", false, question), null);
});

test("no key does anything while a text field has the keyboard", () => {
  const { helpers } = loadPanel(inbox);
  for (const stroke of ["1", "2", "a", "enter", "up", "down", "9"]) {
    for (const row of [need(), PLAN, REVIEW, null]) assert.equal(helpers.keyAction(stroke, true, row), null, `${stroke} while typing`);
  }
  assert.equal(helpers.isTyping(new Set()), false);
  assert.equal(helpers.isTyping(new Set(["t1:r1"])), true);
});

test("a digit typed into the focused field is text, and the same digit answers once the field lets go", async () => {
  const p = await open([need()]);
  const field = p.fields[0]!;
  assert.equal(field.placeholder, "Type an answer");
  field.focus();
  press(p, "1");
  press(p, "a");
  press(p, "enter");
  await settle();
  assert.deepEqual(answers(p), [], "typing never fires a shortcut");
  field.blur();
  press(p, "1");
  await settle();
  assert.deepEqual(answers(p), [{ key: "key-prod", answer: { taskId: "t1", reviewId: "rv1", action: "answer", option: "Redis" } }]);
});

test("each request kind answers via the daemon with the install's key and what that kind settles", async () => {
  const expected = (answer: Record<string, string>) => ({ key: "key-prod", answer: { taskId: "t1", ...answer } });
  const sent = async (row: unknown, act: (p: Panel, f: { text: string; submit(): void } | undefined) => void) => {
    const p = await open([row]);
    act(p, p.fields[0]);
    await settle();
    return answers(p)[0];
  };
  assert.deepEqual(await sent(need(), (p) => press(p, "2")), expected({ reviewId: "rv1", action: "answer", option: "Postgres" }));
  assert.deepEqual(await sent(need(), (_p, f) => { f!.text = "  Use SQLite  "; f!.submit(); }), expected({ reviewId: "rv1", action: "answer", text: "Use SQLite" }), "Enter in the field sends it trimmed");
  assert.deepEqual(await sent(PLAN, (p) => press(p, "a")), expected({ reviewId: "rv-plan", action: "approve_plan", revisionHash: "h1" }));
  assert.deepEqual(await sent(PLAN, (_p, f) => { f!.text = "Split phase 2"; f!.submit(); }), expected({ reviewId: "rv-plan", action: "request_changes", text: "Split phase 2" }));
  assert.deepEqual(await sent(REVIEW, (p) => press(p, "a")), expected({ reviewId: "rv-review", action: "approve_review", revisionHash: "h1" }));
  assert.deepEqual(await sent(REVIEW, (_p, f) => { f!.text = "Missing a test"; f!.submit(); }), expected({ reviewId: "rv-review", action: "reject_review", text: "Missing a test" }));
  assert.equal(await sent(need(), (_p, f) => f!.submit()), undefined, "an empty field sends nothing");
});

test("an answer shows as answered at once, and a refusal brings the card back with the daemon's words", async () => {
  const p = await open([need(), need({ taskId: "t2" })], { exec: (argv) => (argv.path === "/dispatch/herdr/answers" ? failed("other", "This plan changed since you read it.") : undefined) });
  press(p, "1");
  p.render();
  assert.ok(p.drawn.includes("answered-t1:r1"), "answered before the daemon says so");
  assert.equal(p.drawn.includes("need-t1:r1"), false);
  await settle();
  p.render();
  assert.ok(p.drawn.includes("need-t1:r1"), "back in the list");
  assert.ok(p.texts().includes("This plan changed since you read it."));
  assert.equal(p.drawn.includes("answered-t1:r1"), false);

  const ok = await open([need()]);
  press(ok, "1");
  await settle();
  ok.render();
  assert.ok(ok.drawn.includes("answered-t1:r1"));
  assert.ok(ok.texts().includes("Answered · Fix"));
});

test("an install with no board key says so rather than sending", async () => {
  const p = loadPanel(inbox, {
    daemons: daemonsJson(profile("prod", { key: "" })),
    shared: new Map<string, unknown>([[SHARED.daemon, "prod"], [SHARED.tree, { daemon: "prod", tree: treeOf([need()]), error: null, at: 1 }]]),
    exec: () => json({}),
  });
  await settle();
  p.tick();
  p.render();
  press(p, "1");
  await settle();
  assert.deepEqual(answers(p), []);
  p.render();
  assert.ok(p.texts().some((line) => /Run Setup in Mission Control again/.test(line)));
});

test("the first card is open and the rest are one line; a click opens another; arrows move", async () => {
  const p = await open([need(), need({ taskId: "t2", title: "Second" }), need({ taskId: "t3", title: "Third" })]);
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("need-")), ["need-t1:r1", "need-t2:r1", "need-t3:r1"]);
  assert.ok(p.drawn.includes("opt-t1:r1-0"), "the first card shows its options");
  assert.equal(p.drawn.includes("opt-t2:r1-0"), false);

  p.handlers.get("need-t2:r1")!({}, p.cx);
  p.render();
  assert.ok(p.drawn.includes("opt-t2:r1-0"));
  assert.equal(p.drawn.includes("opt-t1:r1-0"), false, "one card is open at a time");

  press(p, "down");
  p.render();
  assert.ok(p.drawn.includes("opt-t3:r1-0"));
  press(p, "down");
  p.render();
  assert.ok(p.drawn.includes("opt-t3:r1-0"), "the last card stays open at the end");
  press(p, "up");
  press(p, "up");
  press(p, "up");
  p.render();
  assert.ok(p.drawn.includes("opt-t1:r1-0"));
});

test("the focused space's repository leads, and its first request is the open card", async () => {
  const p = await open([need({ taskId: "far", repoRoot: "/w/b" }), need({ taskId: "near", repoRoot: "/w/a" })], { cwd: "/w/a/src" });
  assert.deepEqual(p.drawn.filter((id) => id.startsWith("need-")), ["need-near:r1", "need-far:r1"]);
  assert.ok(p.drawn.includes("opt-near:r1-0"));
});

test("a toast's request opens first, once, and the request is cleared", async () => {
  const p = await open([need(), need({ taskId: "t2", request: { ...QUESTION_2, reviewId: "rv2" } })]);
  p.store.set(SHARED.focusRequest, "rv2");
  p.tick();
  p.render();
  assert.ok(p.drawn.includes("opt-t2:r1-0"));
  assert.equal(p.store.get(SHARED.focusRequest), null);
});
const QUESTION_2 = { reviewId: "x", kind: "question", question: "Which?", options: ["A", "B"], allowsText: false, revisionHash: null, summary: null };

test("a plan is fetched and read as Markdown, with Approve and a field for the changes", async () => {
  const p = await open([PLAN]);
  assert.deepEqual(p.requests.filter((request) => request.path.startsWith("/dispatch/herdr/requests/")).map((request) => request.path), ["/dispatch/herdr/requests/rv-plan"]);
  assert.ok(p.trace.some(([name, arg]) => name === "markdown" && arg === "# The plan\n\nDo it."));
  assert.ok(p.drawn.includes("approve-t1:r1"));
  assert.ok(p.drawn.includes("send-t1:r1"));
  assert.equal(p.fields[0]!.placeholder, "What should change?");
  p.handlers.get("approve-t1:r1")!({}, p.cx);
  await settle();
  assert.equal(answers(p)[0]!.answer.action, "approve_plan");
});

test("a plan that cannot be fetched shows why, and a request only the dashboard settles opens the dashboard", async () => {
  const bad = await open([PLAN], { exec: (argv) => (argv.path.startsWith("/dispatch/herdr/requests/") ? failed("other", "That request is gone.") : undefined) });
  assert.ok(bad.texts().includes("That request is gone."));

  const p = await open([DASH]);
  assert.equal(p.drawn.some((id) => id.startsWith("opt-") || id.startsWith("approve-")), false);
  p.handlers.get("dash-t-dash:r1")!({}, p.cx);
  await settle();
  assert.deepEqual(p.execs.filter(([file]) => file === "open"), [["open", "http://127.0.0.1:7317/?plan=p1"]]);

  const noRequest = await open([need({ taskId: "t-x", request: null })]);
  assert.ok(noRequest.drawn.includes("dash-t-x:r1"), "a row with no request still leads to the dashboard");
});

test("nothing waiting says so, and a daemon that cannot be read says which one and what to do", async () => {
  const empty = await open([]);
  assert.ok(empty.texts().includes("Nothing needs you."));

  const down = await open([], { state: { daemon: "prod", tree: null, error: { title: "Mission Control isn't running.", detail: "Open it and this panel fills in on its own." }, at: 2 } });
  assert.ok(down.texts().includes("prod: Mission Control isn't running."));
  assert.ok(down.texts().includes("Open it and this panel fills in on its own."));
  assert.equal(down.texts().includes("Nothing needs you."), false);
});

test("only the selected daemon's tree is shown", async () => {
  const p = await open([need()], { daemon: "dev" });
  assert.equal(p.drawn.some((id) => id.startsWith("need-")), false, "a tree written for prod is not shown under dev");
  assert.equal(p.texts().includes("Nothing needs you."), false, "and no empty claim is made either");
});

test("a card that leaves the inbox gives up its field", async () => {
  const p = await open([need()]);
  const field = p.fields[0]!;
  p.store.set(SHARED.tree, { daemon: "prod", tree: treeOf([]), error: null, at: 2 });
  p.tick();
  assert.equal(field.released, true);
});

test("Enter outside the field sends what was typed in it", async () => {
  const p = await open([need()]);
  const field = p.fields[0]!;
  field.text = "Use SQLite";
  press(p, "enter");
  await settle();
  assert.equal(answers(p)[0]!.answer.text, "Use SQLite");
});

test("the focus command gives the panel the keyboard", async () => {
  const p = await open([need()]);
  assert.doesNotThrow(() => p.sendCommand("focus"));
});

test("an option label longer than the panel is cut inside its button, and nine or more options all show", async () => {
  const long = "Option three with a really long label that would run out of a narrow panel";
  const options = Array.from({ length: 11 }, (_, i) => (i === 2 ? long : `Option ${i + 1}`));
  const p = await open([need({ request: { ...need().request, options } })]);
  assert.equal(p.drawn.filter((id) => id.startsWith("opt-")).length, 11);
  const names = p.trace.map(([name]) => name);
  assert.ok(names.includes("max_w_full"), "a button never grows past its row");
  assert.ok(p.texts().includes("3  " + long), "the full label is still what the button says");
  assert.ok(p.texts().includes("Option 10"), "past nine, options have no digit and still answer by click");
});
