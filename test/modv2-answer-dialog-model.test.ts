import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchInboxItem } from "../src/shared/home-dispatch.ts";
import {
  DASHBOARD_LABEL,
  FIRST_PAGE,
  RECOMMENDED_SUFFIX,
  SKIP_LABEL,
  askOptionsOf,
  headerOf,
  interpret,
  moreLabel,
  openingLine,
  pageOf,
  pageRanges,
  repliesReadable,
  routeOf,
  splitPicks,
  waitingItems,
  type DialogQuestion,
  type PageState,
} from "../src/modv2/hooks/answer-dialog-model.ts";
import { inbox, item } from "./helpers/modv2-inbox-fixtures.ts";

const DASHBOARD = "http://127.0.0.1:7317/";
const labels = (n: number) => Array.from({ length: n }, (_, i) => `Option ${i + 1}`);

function asked(pending: Partial<NonNullable<HomeDispatchInboxItem["pending"]>>, over: Partial<HomeDispatchInboxItem> = {}): HomeDispatchInboxItem {
  return item({
    taskId: "t1",
    title: "auth-docs",
    state: "waiting",
    pending: { reviewId: "r1", kind: "question", question: "Delete the shim?", allowsText: true, dashboardOnly: false, ...pending },
    ...over,
  });
}

function questionOf(pending: Partial<NonNullable<HomeDispatchInboxItem["pending"]>>, over: Partial<HomeDispatchInboxItem> = {}): DialogQuestion {
  const route = routeOf(asked(pending, over), DASHBOARD);
  assert.equal(route?.kind, "ask");
  return (route as Extract<typeof route, { kind: "ask" }>).question;
}

/** Every page's shown labels, walking "More options" from the first page. */
function walk(question: DialogQuestion): string[][] {
  const pages: string[][] = [];
  let state: PageState = FIRST_PAGE;
  for (let guard = 0; guard < 10; guard++) {
    const page = pageOf(question, state);
    const shown = page.choices.map((choice) => choice.shown);
    pages.push(shown);
    const more = shown.find((label) => label.startsWith("More options"));
    if (!more) break;
    const next = interpret(question, state, more);
    assert.equal(next.kind, "next");
    state = (next as Extract<typeof next, { kind: "next" }>).state;
  }
  return pages;
}

test("routes a question or a resident request to the dialog, and plans, diffs and forms to the dashboard", () => {
  assert.equal(routeOf(asked({}), DASHBOARD)?.kind, "ask");
  assert.equal(routeOf(asked({ kind: "resident-request" }), DASHBOARD)?.kind, "ask");
  for (const kind of ["plan", "plan-decisions", "diff", "plan-review"] as const) {
    const route = routeOf(asked({ kind, link: kind === "plan" ? "/?plan=p1&revision=2" : undefined }), DASHBOARD);
    assert.equal(route?.kind, "dashboard", kind);
  }
  const plan = routeOf(asked({ kind: "plan", link: "/?plan=p1&revision=2" }), DASHBOARD);
  assert.deepEqual(plan, { kind: "dashboard", reviewId: "r1", title: "auth-docs", link: "http://127.0.0.1:7317/?plan=p1&revision=2" });
  // `dashboardOnly` is the dashboard's, unless a multi-select question with options says it is ours.
  assert.equal(routeOf(asked({ dashboardOnly: true }), DASHBOARD)?.kind, "dashboard");
  assert.equal(routeOf(asked({ dashboardOnly: true, multiSelect: true, options: ["A", "B"] }), DASHBOARD)?.kind, "ask");
  assert.equal(routeOf(asked({ dashboardOnly: true, multiSelect: true }), DASHBOARD)?.kind, "dashboard");
  assert.equal(routeOf(item({ taskId: "idle" }), DASHBOARD), null);
});

test("shows the call sign as the chip, else the title cut to 12 characters, and the title before the question", () => {
  assert.equal(headerOf({ title: "auth-docs", callSign: "Nova" }), "Nova");
  assert.equal(headerOf({ title: "a-very-long-task-title" }), "a-very-long…");
  assert.equal(headerOf({ title: "a-very-long-task-title" }).length, 12);
  const question = questionOf({}, { callSign: "Nova" });
  assert.equal(question.header, "Nova");
  assert.equal(question.worker, 'auth-docs "Nova"');
  assert.equal(question.prompt, "auth-docs\n\nDelete the shim?");
});

test("puts the recommended option first with its suffix, and reads it back as the bare label", () => {
  const question = questionOf({ options: ["Keep", "Delete", "Archive"], recommended: "Delete" });
  assert.deepEqual(question.options, ["Delete", "Keep", "Archive"]);
  const page = pageOf(question, FIRST_PAGE);
  assert.deepEqual(askOptionsOf(page), { options: [`Delete${RECOMMENDED_SUFFIX}`, "Keep", "Archive"], header: "auth-docs" });
  assert.deepEqual(interpret(question, FIRST_PAGE, `Delete${RECOMMENDED_SUFFIX}`), { kind: "send", answer: { option: "Delete" } });
  assert.deepEqual(interpret(question, FIRST_PAGE, "Keep"), { kind: "send", answer: { option: "Keep" } });
  // A recommendation that names no option is ignored.
  assert.deepEqual(questionOf({ options: ["A", "B"], recommended: "Z" }).options, ["A", "B"]);
});

test("text typed under Other is sent as the person's words", () => {
  const question = questionOf({ options: ["Keep", "Delete"] });
  assert.deepEqual(interpret(question, FIRST_PAGE, "  archive it instead "), { kind: "send", answer: { text: "archive it instead" } });
  assert.deepEqual(interpret(question, FIRST_PAGE, "   "), { kind: "skip" });
});

test("a free-text question asks under Other beside Skip for now and Open in dashboard", () => {
  const question = questionOf({});
  const page = pageOf(question, FIRST_PAGE);
  assert.deepEqual(page.choices.map((choice) => choice.shown), [SKIP_LABEL, DASHBOARD_LABEL]);
  assert.match(page.prompt, /Type your answer under Other\.$/);
  assert.deepEqual(interpret(question, FIRST_PAGE, "ship it"), { kind: "send", answer: { text: "ship it" } });
  assert.deepEqual(interpret(question, FIRST_PAGE, SKIP_LABEL), { kind: "skip" });
  assert.deepEqual(interpret(question, FIRST_PAGE, DASHBOARD_LABEL), { kind: "dashboard" });
});

test("a single option is never padded with Yes and No", () => {
  const question = questionOf({ options: ["Go"] });
  assert.deepEqual(pageOf(question, FIRST_PAGE).choices.map((choice) => choice.shown), ["Go", SKIP_LABEL]);
});

test("pages hold four options at most: three and More options, the last up to four", () => {
  assert.deepEqual(pageRanges(2), [[0, 2]]);
  assert.deepEqual(pageRanges(4), [[0, 4]]);
  assert.deepEqual(pageRanges(5), [[0, 3], [3, 5]]);
  assert.deepEqual(pageRanges(7), [[0, 3], [3, 7]]);
  assert.deepEqual(pageRanges(10), [[0, 3], [3, 6], [6, 10]]);
  assert.deepEqual(pageRanges(12), [[0, 3], [3, 6], [6, 10]]);
  for (const n of [2, 3, 4, 5, 6, 7, 8, 9, 10, 12]) {
    for (const page of walk(questionOf({ options: labels(n) }))) {
      assert.ok(page.length >= 2 && page.length <= 4, `${n} options: a page of ${page.length}`);
    }
  }
});

test("5, 7, 10 and 12 options page through every option up to ten, single select", () => {
  assert.deepEqual(walk(questionOf({ options: labels(5) })), [
    ["Option 1", "Option 2", "Option 3", moreLabel(2)],
    ["Option 4", "Option 5"],
  ]);
  assert.deepEqual(walk(questionOf({ options: labels(7) })), [
    ["Option 1", "Option 2", "Option 3", moreLabel(4)],
    ["Option 4", "Option 5", "Option 6", "Option 7"],
  ]);
  assert.deepEqual(walk(questionOf({ options: labels(10) })), [
    ["Option 1", "Option 2", "Option 3", moreLabel(7)],
    ["Option 4", "Option 5", "Option 6", moreLabel(4)],
    ["Option 7", "Option 8", "Option 9", "Option 10"],
  ]);
  const twelve = questionOf({ options: labels(12) });
  assert.deepEqual(walk(twelve), [
    ["Option 1", "Option 2", "Option 3", moreLabel(7)],
    ["Option 4", "Option 5", "Option 6", moreLabel(4)],
    ["Option 7", "Option 8", "Option 9", "Option 10"],
  ]);
  // The last page names what is past the dialog's reach, never dropping it silently.
  assert.match(pageOf(twelve, { page: 2, picks: [] }).prompt, /2 more options are in the dashboard\./);
  assert.doesNotMatch(pageOf(twelve, FIRST_PAGE).prompt, /in the dashboard/);
  assert.match(pageOf(twelve, FIRST_PAGE).prompt, /Page 1 of 3\./);
  // Picking an option on a later page sends it.
  assert.deepEqual(interpret(twelve, { page: 2, picks: [] }, "Option 9"), { kind: "send", answer: { option: "Option 9" } });
});

test("the recommended option is on page one however many there are", () => {
  const question = questionOf({ options: labels(10), recommended: "Option 9" });
  assert.equal(walk(question)[0]![0], `Option 9${RECOMMENDED_SUFFIX}`);
});

test("multi select keeps picks across pages and sends every pick when a page ends without More options", () => {
  const question = questionOf({ options: labels(7), multiSelect: true, dashboardOnly: true });
  const first = pageOf(question, FIRST_PAGE);
  assert.equal(askOptionsOf(first).multiSelect, true);
  const next = interpret(question, FIRST_PAGE, `Option 1, Option 3, ${moreLabel(4)}`);
  assert.deepEqual(next, { kind: "next", state: { page: 1, picks: ["Option 1", "Option 3"] } });
  const state = (next as Extract<typeof next, { kind: "next" }>).state;
  assert.match(pageOf(question, state).prompt, /Picked so far: Option 1, Option 3\./);
  assert.deepEqual(interpret(question, state, "Option 6"), { kind: "send", answer: { options: ["Option 1", "Option 3", "Option 6"] } });
  // A page answered with nothing new still sends what was picked before.
  assert.deepEqual(interpret(question, state, ""), { kind: "send", answer: { options: ["Option 1", "Option 3"] } });
  // Nothing picked anywhere sends nothing.
  assert.deepEqual(interpret(question, FIRST_PAGE, ""), { kind: "skip" });
});

test("multi select reads the person's words typed under Other beside picks", () => {
  const question = questionOf({ options: ["Web", "Server", "CLI"], multiSelect: true, dashboardOnly: true });
  assert.deepEqual(interpret(question, FIRST_PAGE, "Web, CLI, and the docs"), { kind: "send", answer: { options: ["Web", "CLI"], text: "and the docs" } });
  assert.deepEqual(interpret(question, FIRST_PAGE, "only the docs"), { kind: "send", answer: { text: "only the docs" } });
});

test("multi select reads the recommended suffix among picks, and the longest label first", () => {
  assert.deepEqual(splitPicks("Ab, B", ["A", "Ab", "B"]), { picks: ["Ab", "B"], rest: "" });
  const question = questionOf({ options: ["Red", "Blue"], recommended: "Blue", multiSelect: true, dashboardOnly: true });
  assert.deepEqual(interpret(question, FIRST_PAGE, `Blue${RECOMMENDED_SUFFIX}, Red`), { kind: "send", answer: { options: ["Blue", "Red"] } });
});

test("a question whose reply could name the wrong options goes to the dashboard", () => {
  const routed = (pending: Partial<NonNullable<HomeDispatchInboxItem["pending"]>>) => routeOf(asked(pending), DASHBOARD)?.kind;
  // Picking web and server reads back as "web, server", which is also an option.
  assert.equal(routed({ options: ["web", "server", "web, server"], multiSelect: true, dashboardOnly: true }), "dashboard");
  assert.equal(routed({ options: ["Red, bold", "Blue"], multiSelect: true, dashboardOnly: true }), "dashboard");
  // A comma is fine where only one option is picked: the reply is the whole label.
  assert.equal(routed({ options: ["Red, bold", "Blue"] }), "ask");
  // Two options showing the same label, the recommended suffix included, or one showing as a control.
  assert.equal(routed({ options: ["Fast", `Fast${RECOMMENDED_SUFFIX}`], recommended: "Fast" }), "dashboard");
  assert.equal(routed({ options: ["A", "A"] }), "dashboard");
  assert.equal(routed({ options: [SKIP_LABEL] }), "dashboard");
  assert.equal(routed({ options: ["Keep", DASHBOARD_LABEL] }), "dashboard");
  assert.equal(routed({ options: [...labels(6), moreLabel(3)] }), "dashboard");
  assert.equal(repliesReadable(labels(10), "Option 4", true), true);
});

test("waiting items are what Needs you lists, oldest first", () => {
  const a = asked({ reviewId: "ra" }, { taskId: "a", changedAt: 30 });
  const b = asked({ reviewId: "rb" }, { taskId: "b", changedAt: 10 });
  const running = item({ taskId: "c", changedAt: 5 });
  assert.deepEqual(waitingItems(inbox([a, b, running], ["a", "b"])).map((it) => it.taskId), ["b", "a"]);
});

test("the command says what opens and what the dashboard keeps, or that nothing needs you", () => {
  assert.equal(openingLine(0, []), "Nothing needs you right now.");
  assert.equal(openingLine(1, []), "Opening 1 question.");
  assert.equal(openingLine(3, ['"plan" needs you in the dashboard: x']), 'Opening 3 questions, oldest first.\n"plan" needs you in the dashboard: x');
});
