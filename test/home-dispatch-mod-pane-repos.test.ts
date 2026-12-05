// The pane is global: each tab groups its rows under `THIS REPO  {name} · n` and `OTHER REPOS · n`, using
// the daemon's `inThisRepo` and `repoName`, never recomputed in the mod. These run against the fake host
// and fake daemon; no engine and no model tokens are involved.
import assert from "node:assert/strict";
import test from "node:test";
import type { PaneView } from "../src/mod/pane/types.ts";
import type { HomeDispatchInboxItem, HomeDispatchResident } from "../src/shared/home-dispatch.ts";
import { BLOCKED, NOW, QUESTION, REVISION, all, item, rig } from "./helpers/pane-rig.ts";

const HERE = { repoName: "mission-control", inThisRepo: true } as const;
const ELSEWHERE = (repoName: string) => ({ repoName, inThisRepo: false }) as const;

const ask = (taskId: string, title: string, age: number, scope: Partial<HomeDispatchInboxItem>, options: string[] = ["Yes", "No"]) =>
  item({
    taskId, title, state: "waiting", changedAt: NOW - age, ...scope,
    pending: { reviewId: "rv-" + taskId, kind: "question", question: "Question for " + title + "?", options, allowsText: false, dashboardOnly: false },
  });

const rowLabels = (view: PaneView): string[] => view.buttons.filter((b) => b.group === "row").map((b) => b.spans!.map((s) => s.text).join(""));
const resident = (partial: Partial<HomeDispatchResident>): HomeDispatchResident => ({
  runId: "run-1", taskId: "mc-r001", name: "Agent Shepherd", builtIn: true, repos: 1, loopState: "working",
  needsYou: false, iteration: 3, nextWakeAt: null, pauseReason: null, wakeReason: null, runRequestedAt: null,
  contextPercent: null, costUsd: null, ...partial,
});

test("Needs you groups this repo first, then other repos, each in the daemon's order and tagged with its repo", async () => {
  const oldElsewhere = ask("mc-o1", "billing retry", 7_200_000, ELSEWHERE("billing-api"));
  const newerHere = ask("mc-h1", "logger swap", 600_000, HERE);
  const olderHere = ask("mc-h2", "config rename", 1_800_000, HERE);
  const blockedElsewhere = item({ ...BLOCKED, taskId: "mc-o2", title: "web migration", ...ELSEWHERE("web-app") });
  const r = await rig([oldElsewhere, newerHere, olderHere, blockedElsewhere]);
  const view = r.draw("dock", 160);
  const t = all(view);
  assert.match(t, /Needs you · 4/);
  // The session registered /fake/repo. A matching task can name a different primary repository.
  assert.match(t, /THIS REPO {2}repo · 2/);
  assert.match(t, /OTHER REPOS · 2/);
  assert.ok(t.indexOf("THIS REPO") < t.indexOf("config rename") && t.indexOf("OTHER REPOS") < t.indexOf("billing retry"));
  assert.ok(t.indexOf("logger swap") < t.indexOf("OTHER REPOS"), "this repo's rows all come before the other group");
  // Within a group: oldest waiting first, then blocked.
  assert.deepEqual(rowLabels(view), ["▲ config rename", "▲ logger swap", "▲ billing retry", "✗ web migration"]);
  // Other-repo rows carry their repo name; this repo's rows do not repeat it.
  assert.match(t, /billing-api · asks a question · 2h/);
  assert.match(t, /web-app · blocked/);
  assert.doesNotMatch(t, /mission-control · asks a question/);
  // The groups are separated by a blank line, and the dim role marks the other group.
  const header = (text: string) => view.nodes!.flatMap((n) => (n.kind === "text" ? [n.line.spans] : [])).find((s) => s[0]?.text === text)!;
  assert.equal(header("THIS REPO")[0]!.role, "strong");
  assert.equal(header("OTHER REPOS")[0]!.role, "meta");
  assert.ok(view.lines.includes(" "));
  assert.doesNotMatch(t, /mc-o1|mc-h1/);
});

test("the group labels read as plain words, so they carry the meaning with NO_COLOR", async () => {
  const r = await rig([
    ask("mc-h1", "logger swap", 1000, { ...HERE, repoName: "\u001b[31mmission-control" }),
    ask("mc-o1", "billing retry", 2000, ELSEWHERE("\u001b[31mbilling-api")),
  ]);
  const view = r.draw();
  // Roles only add colour; stripping every role leaves the same words, and no label depends on one.
  const plainText = view.nodes!.flatMap((n) => (n.kind === "text" ? [n.line.spans.map((s) => s.text).join("")] : []));
  assert.ok(plainText.includes("THIS REPO  repo · 1"));
  assert.ok(plainText.includes("OTHER REPOS · 1"));
  assert.ok(view.text.every((line) => !line.includes("\u001b")));
  assert.match(all(view), /billing-api · asks a question/);
});

test("an empty this-repo group says Nothing waiting here while other repos have items, and an empty other group is omitted", async () => {
  const onlyElsewhere = await rig([ask("mc-o1", "billing retry", 1000, ELSEWHERE("billing-api")), item({ taskId: "mc-r", title: "mine running", state: "running", ...HERE })]);
  const needs = all(onlyElsewhere.draw());
  assert.match(needs, /THIS REPO {2}repo · 0\nNothing waiting here\n/);
  assert.match(needs, /OTHER REPOS · 1/);

  const onlyHere = await rig([ask("mc-h1", "logger swap", 1000, HERE)]);
  const t = all(onlyHere.draw());
  assert.match(t, /THIS REPO {2}repo · 1/);
  assert.doesNotMatch(t, /OTHER REPOS|Nothing waiting here/);

  // Nothing at all keeps the existing empty line and no group headers.
  const none = await rig([]);
  const empty = all(none.draw());
  assert.match(empty, /Nothing needs you right now\./);
  assert.doesNotMatch(empty, /THIS REPO|OTHER REPOS/);
});

test("the row cap applies per group: a long other-repos list never pushes this repo out, and each group ends with its own +N more", async () => {
  const here = Array.from({ length: 6 }, (_, i) => ask("mc-h" + i, "here " + i, 100_000 - i, HERE));
  const other = Array.from({ length: 9 }, (_, i) => ask("mc-o" + i, "other " + i, 200_000 - i, ELSEWHERE("billing-api")));
  const r = await rig([...other, ...here]);
  const inline = r.draw("inline", 100);
  const rows = rowLabels(inline);
  assert.equal(rows.filter((l) => l.includes("here ")).length, 4);
  assert.equal(rows.filter((l) => l.includes("other ")).length, 4);
  assert.equal(inline.lines.filter((l) => l === "+2 more in the dashboard").length, 1);
  assert.equal(inline.lines.filter((l) => l === "+5 more in the dashboard").length, 1);
  const t = all(inline);
  assert.ok(t.indexOf("+2 more in the dashboard") < t.indexOf("OTHER REPOS"), "this repo's +N more ends its own group");
  assert.match(t, /THIS REPO {2}repo · 6/);
  assert.match(t, /OTHER REPOS · 9/);
  // Docked there is room for every row.
  const dock = r.draw("dock", 160);
  assert.equal(rowLabels(dock).length, 15);
  assert.doesNotMatch(all(dock), /more in the dashboard/);
});

test("the open row draws past its group's cap, so focus never lands on nothing", async () => {
  const other = Array.from({ length: 6 }, (_, i) => ask("mc-o" + i, "other " + i, 200_000 - i * 10, ELSEWHERE("billing-api")));
  const r = await rig([ask("mc-h0", "here 0", 10, HERE), ...other]);
  r.draw();
  r.ctl.focusKey("row:mc-o5");
  r.ctl.select("mc-o5");
  const view = r.draw("inline", 100);
  assert.ok(rowLabels(view).some((l) => l.includes("other 5")));
  assert.match(all(view), /Question for other 5\?/);
});

test("focus walks one list across the group boundary: this repo first, and the next item after an answer may be another repo's", async () => {
  const r = await rig([
    ask("mc-o1", "billing retry", 5_000_000, ELSEWHERE("billing-api")),
    ask("mc-h1", "logger swap", 1_000_000, HERE),
  ]);
  const view = r.draw();
  // The engine's ring walks buttons in draw order; the group header is text, so it is never a stop.
  assert.deepEqual(view.buttons.filter((b) => b.group === "row").map((b) => b.key), ["row:mc-h1", "row:mc-o1"]);
  assert.equal(r.ctl.focused()?.taskId, "mc-h1");
  assert.deepEqual(view.buttons.filter((b) => b.autoFocus).map((b) => b.key), ["row:mc-h1"]);
  // Answering the last item of this repo moves focus onto the first of the other group.
  await r.fake.press("1 Yes");
  assert.equal(r.focused.at(-1), "row:mc-o1");
  assert.equal(r.ctl.focused()?.taskId, "mc-o1");
  // Moving the ring onto an other-repo row opens it, as it does for this repo's.
  const again = await rig([ask("mc-h1", "logger swap", 1000, HERE), ask("mc-o1", "billing retry", 2000, ELSEWHERE("billing-api"))]);
  again.draw();
  again.ctl.focusKey("row:mc-o1");
  assert.equal(again.ctl.focused()?.taskId, "mc-o1");
});

test("answering an item from another repo works the same: digits, text and plan approval with Enter", async () => {
  const other = ask("mc-o1", "billing retry", 5_000_000, ELSEWHERE("billing-api"), ["Keep", "Delete"]);
  const plan = item({
    taskId: "mc-op", title: "ledger plan", state: "waiting", changedAt: NOW - 4_000_000, ...ELSEWHERE("ledger"),
    pending: { reviewId: "rv-op", kind: "plan", summary: "Split the ledger writer.", revisionHash: REVISION, allowsText: false, dashboardOnly: false },
  });
  const r = await rig([QUESTION, other, plan]);
  r.draw();
  r.ctl.select("mc-o1");
  const view = r.draw();
  const digits = view.buttons.filter((b) => b.group === "action" && /^\d$/.test(b.hotkey ?? ""));
  assert.deepEqual(digits.map((b) => b.hotkey), ["1", "2"]);
  assert.ok(view.buttons.some((b) => b.hotkey === "c" && b.label === "c chat"), "c chat is offered for an other-repo item");
  await r.fake.press("2 Delete");
  assert.equal(r.posts.length, 1);
  assert.equal(r.posts[0]!.taskId, "mc-o1");
  assert.equal(r.posts[0]!.option, "Delete");
  assert.match(r.ctl.view().notice?.text ?? "", /Sent to "billing retry": Delete/);

  r.ctl.select("mc-op");
  const planView = r.draw();
  const approve = planView.buttons.find((b) => b.group === "action" && b.primary);
  assert.ok(approve && approve.hotkey === undefined && approve.label.startsWith("Approve rev "));
  await approve.press();
  assert.equal(r.posts.at(-1)!.action, "approve_plan");
  assert.equal(r.posts.at(-1)!.taskId, "mc-op");
});

test("c chat opens the other-repo worker's conversation", async () => {
  const other = ask("mc-o1", "billing retry", 5_000_000, ELSEWHERE("billing-api"));
  const r = await rig([other]);
  r.draw();
  r.ctl.openChat("mc-o1");
  assert.match(all(r.draw()), /Chat with billing retry/);
});

test("Tasks groups running and ready work by repository, with the cap per group", async () => {
  const mine = [item({ taskId: "mc-a", title: "my run", state: "running", elapsedMs: 60_000, ...HERE }), item({ taskId: "mc-b", title: "my ready", state: "ready", ...HERE })];
  const theirs = Array.from({ length: 6 }, (_, i) => item({ taskId: "mc-t" + i, title: "their run " + i, state: "running", elapsedMs: 1000, ...ELSEWHERE("billing-api") }));
  const r = await rig([...theirs, ...mine]);
  r.ctl.selectTab("tasks");
  const inline = r.draw("inline", 100);
  const t = all(inline);
  assert.match(t, /THIS REPO {2}repo · 2/);
  assert.match(t, /OTHER REPOS · 6/);
  assert.ok(t.indexOf("my ready") < t.indexOf("OTHER REPOS"));
  assert.equal(inline.lines.filter((l) => l.startsWith("● their run")).length, 4);
  assert.match(t, /\+2 more in the dashboard/);
  assert.match(t, /● their run 0 +billing-api · 0m|● their run 0 +billing-api · now/);
  assert.doesNotMatch(t.slice(0, t.indexOf("OTHER REPOS")), /billing-api/);
  assert.match(t, /Tasks +●{0,6}.*slots/);
});

test("Tasks with only other repos' work says Nothing waiting here under this repo", async () => {
  const r = await rig([item({ taskId: "mc-t", title: "their run", state: "running", ...ELSEWHERE("billing-api") })]);
  r.ctl.selectTab("tasks");
  const t = all(r.draw());
  // No item anywhere is this repo's, so the header takes the session's own repository name (the fake registers /fake/repo).
  assert.match(t, /THIS REPO {2}repo · 0/);
  assert.match(t, /Nothing waiting here/);
});

test("Workflows groups runs by repository and tags other repos' runs", async () => {
  const mine = item({ ...BLOCKED, taskId: "mc-wh", title: "my migration", ...HERE });
  const theirs = item({ ...BLOCKED, taskId: "mc-wo", title: "their migration", ...ELSEWHERE("billing-api") });
  const r = await rig([theirs, mine]);
  r.ctl.selectTab("workflows");
  const t = all(r.draw());
  assert.match(t, /Workflows · 2/);
  assert.match(t, /THIS REPO {2}repo · 1/);
  assert.match(t, /OTHER REPOS · 1/);
  assert.ok(t.indexOf("my migration") < t.indexOf("OTHER REPOS") && t.indexOf("OTHER REPOS") < t.indexOf("their migration"));
  assert.match(t, /their migration +billing-api · blocked/);
});

test("Residents groups by repository; the first resident drawn is this repo's, and other repos' carry their name", async () => {
  const r = await rig([QUESTION]);
  const list = [
    resident({ runId: "run-o", name: "Elsewhere Bot", ...ELSEWHERE("billing-api") }),
    resident({ runId: "run-h", name: "Local Bot", repoName: "mission-control", inThisRepo: true }),
  ];
  r.daemon.override("GET /dispatch/residents", () => ({ body: { residents: list } }));
  r.draw();
  r.ctl.selectTab("residents");
  await r.ctl.tick();
  const view = r.draw();
  const t = all(view);
  assert.match(t, /Residents · 2/);
  assert.match(t, /THIS REPO {2}repo · 1/);
  assert.match(t, /OTHER REPOS · 1/);
  assert.deepEqual(view.buttons.filter((b) => b.group === "row").map((b) => b.key), ["resident:run-h", "resident:run-o"]);
  assert.deepEqual(view.buttons.filter((b) => b.autoFocus).map((b) => b.key), ["resident:run-h"]);
  assert.match(t, /Elsewhere Bot.*billing-api/);
  // Actions work for another repo's resident as they do for this one's.
  const calls: string[] = [];
  r.daemon.override("POST /dispatch/residents/:runId/:action", (request) => {
    calls.push(request.params.runId + "/" + request.params.action);
    return { body: {} };
  });
  r.ctl.focusResident("run-o");
  r.draw();
  await r.fake.press("n Run now");
  assert.deepEqual(calls, ["run-o/run-now"]);
});

test("an older daemon with no repository fields reads as this repo only, with no other group", async () => {
  const r = await rig([QUESTION]);
  const t = all(r.draw());
  assert.match(t, /THIS REPO {2}repo · 1/);
  assert.doesNotMatch(t, /OTHER REPOS/);
});

test("the group counts and the Needs you total agree with the global inbox", async () => {
  const items = [
    ask("mc-h1", "a", 1000, HERE), ask("mc-h2", "b", 2000, HERE),
    ask("mc-o1", "c", 3000, ELSEWHERE("billing-api")), ask("mc-o2", "d", 4000, ELSEWHERE("web-app")), ask("mc-o3", "e", 5000, ELSEWHERE("web-app")),
  ];
  const r = await rig(items);
  const t = all(r.draw());
  const total = Number(/Needs you · (\d+)/.exec(t)![1]);
  const here = Number(/THIS REPO.* · (\d+)/.exec(t)![1]);
  const other = Number(/OTHER REPOS · (\d+)/.exec(t)![1]);
  assert.equal(total, r.state.inbox.needsYou.length);
  assert.equal(here + other, total);
});
