/**
 * A resident's request opens in Needs you exactly like a task question (spec 7.22): its options as
 * digit buttons, the free-text field when `allowsText`, chat when available, and the same answers
 * route. One that only the dashboard can decide keeps its pointer.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { FAKE_REPO_ROOT, FAKE_SESSION_ID } from "./helpers/home-dispatch-fakes.ts";
import { all, item, rig } from "./helpers/pane-rig.ts";

type Pending = NonNullable<ReturnType<typeof item>["pending"]>;

function resident(pending: Partial<Pending>) {
  return item({
    taskId: "mc-res",
    title: "release watcher",
    state: "waiting",
    origin: "resident",
    resident: { runId: "run-1", name: "release watcher" },
    pending: { reviewId: "rv-res", kind: "resident-request", question: "Cut the release now?", allowsText: false, dashboardOnly: false, ...pending },
  });
}

const POINTER = "Decide this in the Mission Control dashboard";

test("a resident request with options draws digit buttons on one row and sends the option", async () => {
  const r = await rig([resident({ options: ["Cut it", "Wait"] })]);
  const view = r.draw();
  assert.match(all(view), /Cut the release now\?/);
  assert.deepEqual(view.buttons.filter((b) => b.group === "action").map((b) => [b.label, b.hotkey]), [["1 Cut it", "1"], ["2 Wait", "2"], ["c chat", "c"]]);
  assert.equal(view.inputs?.length ?? 0, 0);
  assert.doesNotMatch(all(view), new RegExp(POINTER));
  assert.match(view.text.at(-1)!, /1-9 answer/);
  await r.fake.press("2 Wait");
  assert.deepEqual(r.posts, [{ action: "answer", sessionId: FAKE_SESSION_ID, cwd: FAKE_REPO_ROOT, taskId: "mc-res", reviewId: "rv-res", option: "Wait" }]);
  assert.equal(r.ctl.needsYou().length, 0);
});

test("a resident request with options and text adds the field after the buttons and sends the text", async () => {
  const r = await rig([resident({ options: ["Cut it"], allowsText: true })]);
  const view = r.draw();
  assert.deepEqual(view.nodes!.filter((n) => n.kind !== "text").map((n) => (n.kind === "button" ? `button:${n.button.group}` : "input")).slice(-3), ["button:action", "button:action", "input"]);
  assert.equal(view.inputs![0]!.placeholder, "Or write an answer");
  await view.inputs![0]!.onSubmit("Cut it after lunch");
  assert.deepEqual(r.posts, [{ action: "answer", sessionId: FAKE_SESSION_ID, cwd: FAKE_REPO_ROOT, taskId: "mc-res", reviewId: "rv-res", text: "Cut it after lunch" }]);
});

test("a text-only resident request draws the field, a type-an-answer hint and no pointer", async () => {
  const r = await rig([resident({ allowsText: true })]);
  const view = r.draw();
  assert.deepEqual(view.buttons.filter((b) => b.group === "action").map((b) => b.label), ["c chat"]);
  assert.equal(view.inputs![0]!.placeholder, "Write an answer");
  assert.match(view.text.at(-1)!, /type an answer/);
  assert.doesNotMatch(all(view), new RegExp(POINTER));
});

test("a resident request offers chat", async () => {
  const r = await rig([resident({ options: ["Cut it"] })]);
  const view = r.draw();
  assert.equal(view.buttons.some((b) => b.label === "c chat"), true);
  assert.match(view.text.at(-1)!, /c chat/);
});

test("a dashboard-only resident request keeps its pointer and offers no answer", async () => {
  const r = await rig([resident({ question: "3 decisions", allowsText: false, dashboardOnly: true, decisions: 3 })]);
  const view = r.draw();
  assert.match(all(view), new RegExp(POINTER));
  assert.equal(view.buttons.filter((b) => b.group === "action").length, 0);
  assert.equal(view.inputs?.length ?? 0, 0);
  assert.doesNotMatch(view.text.at(-1)!, /answer/);
  assert.doesNotMatch(view.text.at(-1)!, /chat/, "no chat button is drawn, so the footer does not offer one");
});
