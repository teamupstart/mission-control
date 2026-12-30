import assert from "node:assert/strict";
import test from "node:test";
import { spansText } from "../src/mod/pane/roles.ts";
import { groupInbox, type InboxTab } from "../src/modv2/hooks/inbox-model.ts";
import { inboxNodes, landingKey, type ChatSnapshot, type InboxActions, type InboxNode, type InboxSnapshot } from "../src/modv2/hooks/inbox-view.ts";
import { proposeFix } from "../src/modv2/hooks/workflow-fix-tool.ts";
import { inbox, item, resident, run } from "./helpers/modv2-inbox-fixtures.ts";

const followed: string[] = [];
const answers: unknown[] = [];
const actions: InboxActions = {
  selectTab: () => undefined,
  togglePick: () => undefined,
  follow: (target) => void followed.push(target.taskId),
  back: () => undefined,
  setDraft: () => undefined,
  send: () => undefined,
  setAnswerDraft: () => undefined,
  answer: (ask, what) => void answers.push({ ...ask, ...what }),
  approve: (plan) => void answers.push({ approve: plan }),
  toggleChanges: (plan) => void answers.push({ toggle: plan }),
  setChangesDraft: (plan, text) => void answers.push({ draft: plan, text }),
  requestChanges: (plan, text) => void answers.push({ changes: plan, text }),
  residentAction: (run, action) => void answers.push({ resident: run, action }),
  formChoose: (form, decisionId, option) => void answers.push({ form: form.reviewId, decisionId, option }),
  formRewrite: (form, decisionId, text) => void answers.push({ form: form.reviewId, decisionId, text }),
  formWriting: (form, open) => void answers.push({ form: form.reviewId, writing: open }),
  setFormDraft: (form, decisionId, text) => void answers.push({ form: form.reviewId, decisionId, draft: text }),
  formStep: (form, delta) => void answers.push({ form: form.reviewId, step: delta }),
  formSubmit: (form) => void answers.push({ form: form.reviewId, submit: true }),
  formDismiss: (form) => void answers.push({ form: form.reviewId, dismiss: true }),
  fixCount: (fix, delta) => void answers.push({ fixCount: fix.requestId, delta }),
  fixAsk: (fix) => void answers.push({ fixAsk: fix.requestId }),
  fixCancel: () => void answers.push({ fixCancel: true }),
  setFixPhrase: (text) => void answers.push({ fixPhrase: text }),
  fixRun: (fix, phrase) => void answers.push({ fixRun: fix.requestId, phrase }),
  dismissNotice: () => void answers.push({ dismissNotice: true }),
  toggleSheet: () => void answers.push({ sheet: true }),
  toggleLaunch: (taskId) => void answers.push({ launch: taskId }),
  toggleLaunchSection: (taskId, sectionId) => void answers.push({ launch: taskId, section: sectionId }),
};

/** The pane as a person reads it: a card as its heading in brackets and its lines, every other node as one line. */
function read(nodes: readonly InboxNode[]): string[] {
  return nodes.flatMap((node) => {
    switch (node.kind) {
      case "text":
        return [spansText(node.line.spans) + (node.line.right ? `  ${spansText(node.line.right)}` : "")];
      case "button":
        return [`[${node.button.spans ? spansText(node.button.spans) : node.button.label}]`];
      case "card":
        return [
          node.press ? `[${spansText(node.card.heading)}]` : spansText(node.card.heading),
          ...node.card.lines.map((line) => `  ${spansText(line)}`),
          ...read(node.controls ?? []).map((line) => `  ${line}`),
        ];
      case "input":
      case "composer":
        return [`<${node.input.placeholder}>`];
      case "link":
        return [`${node.label} -> ${node.href}`];
      case "block":
        return [`{${node.block.kind}:${node.agent}}`];
      case "activity":
        return [`~ ${spansText(node.spans)}${node.working ? " (turning)" : ""}`];
      case "launch":
        return [
          `[${spansText(node.card.summary.spans ?? [])}]${node.card.summary.right ? `  ${spansText(node.card.summary.right)}` : ""}`,
          ...node.card.parts.flatMap((part) => (part.kind === "row" ? read([part.node]).map((line) => `  ${line}`) : [`    | ${part.body.text}`, ...(part.body.note ? [`    ~ ${part.body.note}`] : [])])),
        ];
    }
  });
}

const SECTIONS = groupInbox(
  inbox(
    [
      item({ taskId: "ask", title: "auth-docs", state: "waiting", changedAt: 0, pending: { reviewId: "r", kind: "question", question: "Delete the shim?", allowsText: true, dashboardOnly: false } }),
      item({ taskId: "fix", title: "fix-auth-bug", model: "Opus 4.8", elapsedMs: 5 * 60_000, run: run({ step: 2, of: 3, stages: [{ name: "Checks", tone: "passed" }, { name: "Review", tone: "running" }], stageIndex: 1 }) }),
      item({ taskId: "dead", title: "old-worktree", state: "ready", runtime: null }),
      item({ taskId: "next", title: "headless-banner", state: "queued", queuePosition: 1, runtime: null }),
      item({ taskId: "parked", title: "parked-idea", state: "shelved", runtime: null }),
    ],
    ["ask"],
  ),
  [resident({ runId: "r1", name: "Librarian", loopState: "waiting" })],
);

function snapshot(overrides: Partial<InboxSnapshot> = {}): InboxSnapshot {
  return {
    health: "live",
    sections: SECTIONS,
    dashboardUrl: "http://127.0.0.1:7317/",
    tab: "sessions",
    now: 3 * 60_000,
    chat: null,
    notice: null,
    answering: null,
    answerDrafts: new Map(),
    changing: null,
    changeDrafts: new Map(),
    acting: null,
    shortcuts: null,
    ...overrides,
  };
}

const listOn = (tab: InboxTab): string[] => read(inboxNodes(snapshot({ tab }), 48, actions));

function chat(overrides: Partial<ChatSnapshot> & Pick<ChatSnapshot, "taskId" | "title">): ChatSnapshot {
  return { messages: [], canMessage: true, ended: false, live: null, error: null, sending: false, draft: "", ...overrides };
}

test("Tabs read Running, Backlog, Needs you, Residents, each with its count, on hotkeys 1 to 4", () => {
  const tabs = inboxNodes(snapshot(), 48, actions).flatMap((node) => (node.kind === "button" && node.button.group === "tab" ? [node.button] : []));
  assert.deepEqual(tabs.map((tab) => spansText(tab.spans ?? [])), ["Running 1", "Backlog 2", "Needs you 1", "Residents 1"]);
  assert.deepEqual(tabs.map((tab) => tab.hotkey), ["1", "2", "3", "4"]);
  assert.equal(tabs[0]?.open, true, "Running is selected first");
});

test("The Running tab draws each active session as a card, and pressing its heading follows it", () => {
  const nodes = inboxNodes(snapshot(), 48, actions);
  const lines = read(nodes);
  const at = lines.indexOf("[● fix-auth-bug]");
  assert.ok(at >= 0, lines.join("\n"));
  assert.equal(lines[at + 1], "  ship · Opus 4.8 · 5m");
  assert.ok(lines[at + 2]?.includes("Review 2/2"));
  assert.equal(lines[at + 3], "  rounds ●●○ R2/3");
  assert.ok(!lines.some((line) => line.includes("old-worktree")), "a finished task whose session is gone is not listed");
  assert.ok(!lines.some((line) => line.includes("auth-docs")), "what needs you lives in its own tab");
  const card = nodes.find((node) => node.kind === "card");
  assert.ok(card?.kind === "card" && card.press);
  card.press();
  assert.deepEqual(followed.splice(0), ["fix"]);
});

test("The Backlog tab draws each waiting task as a card with its autopilot state, and a card cannot be followed", () => {
  const nodes = inboxNodes(snapshot({ tab: "backlog" }), 48, actions);
  const lines = read(nodes);
  assert.deepEqual(lines.slice(lines.indexOf("◌ headless-banner")), [
    "◌ headless-banner",
    "  ship · Claude Code",
    "  autopilot on · #1",
    "◌ parked-idea",
    "  ship · Claude Code",
    "  autopilot off",
  ]);
  assert.ok(!nodes.some((node) => node.kind === "link"), "the list links nowhere: the banner shows where Mission Control is");
  assert.ok(!lines.some((line) => line.includes("fix-auth-bug")), "running work lives in its own tab");
  assert.ok(nodes.filter((node) => node.kind === "card").every((node) => node.kind === "card" && node.press === null));
});

test("The Needs you and Residents tabs draw their own cards", () => {
  const needs = listOn("needs-you");
  assert.ok(needs.includes("[▲ auth-docs]"));
  assert.ok(needs.includes("  waited 3m · question"));
  assert.ok(needs.includes("  Delete the shim?"));
  assert.ok(!needs.some((line) => line.includes("fix-auth-bug")));
  assert.ok(listOn("residents").includes("[◌ Librarian]"));
});

test("The headless pane and conversation diagnosis display each coverage count", () => {
  const notice = "Reduced coverage · Build was skipped by the operator after round 2.";
  const counts = "1 earned · 2 carried · 3 failed · 4 skipped · 5 unrun";
  const task = item({ taskId: "reduced-coverage", title: "Review with reduced coverage", state: "blocked", inThisRepo: true,
    run: run({ status: "blocked", blockedReason: "A required check failed", coverageNotice: notice,
      coverageCounts: { earned: 1, carried: 2, failed: 3, skipped: 4, unrun: 5 } }) });
  const reading = inbox([task], [task.taskId]);
  const sections = groupInbox(reading, []);
  const lines = read(inboxNodes(snapshot({ tab: "needs-you", sections }), 80, actions)).map(line => line.trim());
  const at = lines.indexOf(notice);
  assert.notEqual(at, -1);
  assert.equal(lines[at + 1], counts);

  const diagnosis = proposeFix(reading, { task: task.title });
  assert.ok("answer" in diagnosis);
  assert.deepEqual(diagnosis.answer.split("\n").slice(0, 2), [notice, counts]);
});

test("An empty tab says so, and a daemon that is down says so above the last list it had", () => {
  assert.ok(read(inboxNodes(snapshot({ sections: groupInbox(inbox([]), []) }), 48, actions)).includes("No running sessions."));
  assert.ok(read(inboxNodes(snapshot({ tab: "backlog", sections: groupInbox(inbox([]), []) }), 48, actions)).includes("Backlog is empty."));
  const lines = read(inboxNodes(snapshot({ health: "down" }), 48, actions));
  assert.ok(lines.includes("Mission Control isn't running. Retrying…"));
  assert.ok(lines.includes("[● fix-auth-bug]"));
});

test("Following a session leads with Back, its card as the header, then its turns named by agent and the composer", () => {
  const lines = read(
    inboxNodes(
      snapshot({
        chat: chat({
          taskId: "fix",
          title: "fix-auth-bug",
          messages: [
            { id: "1", role: "user", text: "fix it", tools: [], ts: 1 },
            { id: "2", role: "assistant", text: "Done.", tools: [{ name: "Bash", input: JSON.stringify({ command: "npm test" }) }], ts: 2 },
          ],
        }),
      }),
      48,
      actions,
    ),
  );
  assert.equal(lines[0], "[← Back to inbox]");
  assert.equal(lines[1], "● fix-auth-bug", "the header card is not a button");
  assert.deepEqual(lines.filter((line) => line.startsWith("{")), ["{prompt:Claude Code}", "{reply:Claude Code}", "{tool:Claude Code}"]);
  assert.equal(lines.at(-1), "<Message fix-auth-bug>");
  assert.ok(!lines.some((line) => line.startsWith("[Running")), "the tabs give way to the followed session");
});

test("Following a session that needs you points to Mission Control and offers no answer controls", () => {
  const nodes = inboxNodes(snapshot({ chat: chat({ taskId: "ask", title: "auth-docs" }) }), 48, actions);
  const lines = read(nodes);
  assert.ok(lines.includes("▲ Waiting on you: question"));
  assert.ok(lines.includes("Answer in Mission Control ↗ -> http://127.0.0.1:7317/"));
  const buttons = nodes.flatMap((node) => (node.kind === "button" ? [node.button.label] : []));
  assert.deepEqual(buttons, ["← Back to inbox"]);
});

test("An ended session keeps its conversation and drops the composer", () => {
  const ended = chat({ taskId: "dead", title: "old-worktree", messages: [{ id: "1", role: "assistant", text: "All 41 tests pass.", tools: [], ts: 1 }], ended: true });
  const lines = read(inboxNodes(snapshot({ chat: ended }), 48, actions));
  assert.ok(lines.includes("{reply:Claude Code}"));
  assert.ok(lines.includes("This session has ended. Its conversation stays readable here."));
  assert.ok(!lines.some((line) => line.startsWith("<")));
});

const WORKING_LIVE = { state: "running", elapsedMs: 12 * 60_000, subagents: [{ type: "Explore", state: "running" as const, elapsedMs: 1_000, description: null }] };

test("A followed session's live line sits under its latest turn and just above the composer, turning while it works", () => {
  const messages = [
    { id: "1", role: "user" as const, text: "fix it", tools: [], ts: 1 },
    { id: "2", role: "assistant" as const, text: "", tools: [{ name: "Bash", input: JSON.stringify({ command: "npm test" }) }], ts: 2 },
  ];
  const lines = read(inboxNodes(snapshot({ chat: chat({ taskId: "fix", title: "fix-auth-bug", messages, live: WORKING_LIVE }) }), 60, actions));
  assert.deepEqual(lines.slice(-3), ["{tool:Claude Code}", "~ ✻ Working · Bash npm test · 12m · 1 subagent (Explore) (turning)", "<Message fix-auth-bug>"]);

  // The next read says the turn is over: the line changes with it and stops turning.
  const done = [...messages, { id: "3", role: "assistant" as const, text: "All green.", tools: [], ts: 3 }];
  const idle = read(inboxNodes(snapshot({ chat: chat({ taskId: "fix", title: "fix-auth-bug", messages: done, live: { ...WORKING_LIVE, subagents: [] } }) }), 48, actions));
  assert.equal(idle.at(-2), "~ ◌ Idle, waiting for a message · 12m");
});

test("The live line is cut to the pane's columns", () => {
  const messages = [{ id: "2", role: "assistant" as const, text: "", tools: [{ name: "Bash", input: JSON.stringify({ command: "x".repeat(200) }) }], ts: 2 }];
  const nodes = inboxNodes(snapshot({ chat: chat({ taskId: "fix", title: "fix-auth-bug", messages, live: WORKING_LIVE }) }), 40, actions);
  const activity = nodes.find((node) => node.kind === "activity");
  assert.ok(activity?.kind === "activity");
  assert.ok(spansText(activity.spans).length <= 40, spansText(activity.spans));
});

test("No live line before the first read, and none once the session has ended", () => {
  const activityIn = (overrides: Partial<ChatSnapshot>) =>
    inboxNodes(snapshot({ chat: chat({ taskId: "fix", title: "fix-auth-bug", ...overrides }) }), 48, actions).some((node) => node.kind === "activity");
  assert.equal(activityIn({ live: null }), false);
  assert.equal(activityIn({ live: WORKING_LIVE, ended: true }), false);
  assert.equal(activityIn({ live: WORKING_LIVE }), true);
});

test("A followed session that needs you reads as waiting on you at its live edge", () => {
  const lines = read(inboxNodes(snapshot({ chat: chat({ taskId: "ask", title: "auth-docs", live: { ...WORKING_LIVE, subagents: [] } }) }), 48, actions));
  assert.ok(lines.includes("~ ▲ Waiting on you · 12m"), lines.join("\n"));
});

const asks = (pendings: NonNullable<Parameters<typeof item>[0]["pending"]>[]) =>
  groupInbox(
    inbox(
      pendings.map((pending, i) => item({ taskId: `t${i}`, title: `task-${i}`, state: "waiting", changedAt: 0, pending })),
      pendings.map((_, i) => `t${i}`),
    ),
    [],
  );

/** Every answer control under the cards, in draw order. */
function controls(nodes: readonly InboxNode[]) {
  return nodes.flatMap((node) => (node.kind === "card" ? (node.controls ?? []) : []));
}

test("A question in Needs you is answered in place: its options as buttons, then a field for its own words", () => {
  const sections = asks([{ reviewId: "r1", kind: "question", question: "Delete the shim?", options: ["Yes, delete it", "Keep it"], allowsText: true, dashboardOnly: false }]);
  const nodes = inboxNodes(snapshot({ tab: "needs-you", sections, answerDrafts: new Map([["r1", "half typed"]]) }), 48, actions);
  const lines = read(nodes);
  const at = lines.indexOf("[▲ task-0]");
  assert.deepEqual(lines.slice(at, at + 6), ["[▲ task-0]", "  waited 3m · question", "  Delete the shim?", "  [Yes, delete it]", "  [Keep it]", "  <Or write an answer>"]);

  const drawn = controls(nodes);
  const [yes, , field] = drawn;
  assert.ok(yes?.kind === "button" && yes.button.group === "action" && yes.button.hotkey === undefined, "tabs own 1 to 4, so options take no digit");
  yes.button.press();
  assert.ok(field?.kind === "input");
  assert.equal(field.input.value, "half typed");
  field.input.onSubmit("keep it one release");
  assert.deepEqual(answers.splice(0), [
    { taskId: "t0", reviewId: "r1", option: "Yes, delete it" },
    { taskId: "t0", reviewId: "r1", text: "keep it one release" },
  ]);
});

test("While an answer is on its way its buttons dim and its field says so", () => {
  const sections = asks([{ reviewId: "r1", kind: "question", question: "Go?", options: ["Go"], allowsText: true, dashboardOnly: false }]);
  const drawn = controls(inboxNodes(snapshot({ tab: "needs-you", sections, answering: "r1" }), 48, actions));
  assert.ok(drawn[0]?.kind === "button" && drawn[0].button.dim === true);
  assert.ok(drawn[1]?.kind === "input" && drawn[1].input.placeholder === "Sending…");
});

test("A resident's request opens like a question; a plan is decided, not answered; a dashboard-only ask and one with nothing to choose draw no answer buttons", () => {
  const sections = asks([
    { reviewId: "r1", kind: "resident-request", question: "Run it now?", options: ["Run"], allowsText: false, dashboardOnly: false },
    { reviewId: "r2", kind: "plan", summary: "The plan", revisionHash: "abcdef0123", allowsText: false, dashboardOnly: false },
    { reviewId: "r3", kind: "question", question: "Pick in the dashboard", options: ["A"], allowsText: true, dashboardOnly: true },
    { reviewId: "r4", kind: "question", question: "No choices", allowsText: false, dashboardOnly: false },
  ]);
  const nodes = inboxNodes(snapshot({ tab: "needs-you", sections }), 48, actions);
  const byCard = nodes.flatMap((node) => (node.kind === "card" ? [read(node.controls ?? [])] : []));
  assert.deepEqual(byCard, [["[Run]"], ["Revision abcdef01", "[Approve rev abcdef01]", "[Request changes]"], [], ["Answer this one in Mission Control."]]);
});

test("Answer controls are drawn only in Needs you, never while following a session", () => {
  const sections = asks([{ reviewId: "r1", kind: "question", question: "Go?", options: ["Go"], allowsText: true, dashboardOnly: false }]);
  assert.deepEqual(controls(inboxNodes(snapshot({ tab: "sessions", sections }), 48, actions)), []);
  const following = inboxNodes(snapshot({ tab: "needs-you", sections, chat: chat({ taskId: "t0", title: "task-0" }) }), 48, actions);
  assert.deepEqual(controls(following), []);
  assert.ok(!following.some((node) => node.kind === "input"));
});

const PLAN = { reviewId: "p1", kind: "plan" as const, summary: "Split the auth module", revisionHash: "abcdef0123456789", allowsText: false, dashboardOnly: false };
const SHOWN = { taskId: "t0", reviewId: "p1", revisionHash: "abcdef0123456789" };

test("A plan in Needs you is decided in place: its revision, Approve for that revision, and Request changes", () => {
  const nodes = inboxNodes(snapshot({ tab: "needs-you", sections: asks([PLAN]) }), 48, actions);
  const lines = read(nodes);
  const at = lines.indexOf("[▲ task-0]");
  assert.deepEqual(lines.slice(at, at + 6), ["[▲ task-0]", "  waited 3m · plan to approve", "  Split the auth module", "  Revision abcdef01", "  [Approve rev abcdef01]", "  [Request changes]"]);

  const [, approve, changes] = controls(nodes);
  assert.ok(approve?.kind === "button" && approve.button.primary === true && approve.button.hotkey === undefined, "approval takes focus and Enter, never one stray key");
  assert.ok(changes?.kind === "button" && changes.button.hotkey === undefined);
  approve.button.press();
  changes.button.press();
  assert.deepEqual(answers.splice(0), [{ approve: SHOWN }, { toggle: SHOWN }]);
});

test("Request changes opens a field for what should change, with what was typed for that revision", () => {
  const sections = asks([PLAN]);
  const drafts = new Map([["p1@abcdef0123456789", "keep the cache"]]);
  const open = controls(inboxNodes(snapshot({ tab: "needs-you", sections, changing: "p1@abcdef0123456789", changeDrafts: drafts }), 48, actions));
  const field = open[3];
  assert.ok(field?.kind === "input");
  assert.equal(field.input.placeholder, "What should change?");
  assert.equal(field.input.value, "keep the cache");
  field.input.onInput("keep the cache, drop the shim");
  field.input.onSubmit("keep the cache, drop the shim");
  assert.deepEqual(answers.splice(0), [
    { draft: SHOWN, text: "keep the cache, drop the shim" },
    { changes: SHOWN, text: "keep the cache, drop the shim" },
  ]);

  // A field opened for another revision is not this revision's field.
  assert.equal(controls(inboxNodes(snapshot({ tab: "needs-you", sections, changing: "p1@0000" }), 48, actions)).length, 3);
  const sending = controls(inboxNodes(snapshot({ tab: "needs-you", sections, changing: "p1@abcdef0123456789", answering: "p1" }), 48, actions));
  assert.ok(sending[1]?.kind === "button" && sending[1].button.dim === true);
  assert.ok(sending[3]?.kind === "input" && sending[3].input.placeholder === "Sending…");
});

test("A plan the dashboard keeps, or one with no revision to name, draws no decision controls", () => {
  const sections = asks([
    { ...PLAN, dashboardOnly: true },
    { reviewId: "p2", kind: "plan", summary: "No revision yet", allowsText: false, dashboardOnly: false },
  ]);
  assert.deepEqual(controls(inboxNodes(snapshot({ tab: "needs-you", sections }), 48, actions)), []);
});

/** A resident followed from the Residents tab; its task is in the inbox too, as the daemon lists it. */
function residentDetail(overrides: Partial<Parameters<typeof resident>[0]> = {}, extra: Partial<InboxSnapshot> = {}) {
  const sections = groupInbox(inbox([item({ taskId: "task-r1", title: "Librarian", resident: { runId: "r1", name: "Librarian" } })]), [
    resident({ runId: "r1", name: "Librarian", loopState: "waiting", nextWakeAt: 8 * 60_000, ...overrides }),
  ]);
  return inboxNodes(snapshot({ sections, chat: chat({ taskId: "task-r1", title: "Librarian" }), ...extra }), 48, actions);
}

const actionButtons = (nodes: readonly InboxNode[]) => nodes.flatMap((node) => (node.kind === "button" && node.button.group === "action" ? [node.button] : []));

test("A resident's detail view leads with its status and next run, then the actions its state allows", () => {
  const nodes = residentDetail();
  const lines = read(nodes);
  assert.deepEqual(lines.slice(0, 4), ["[← Back to inbox]", "◌ Librarian", "  Waiting · next run in 5m", "[Run now]"], lines.join("\n"));
  assert.equal(lines[4], "[Pause]");
  const buttons = actionButtons(nodes);
  assert.deepEqual(
    buttons.map((b) => b.key),
    ["act:r1:run-now", "act:r1:pause"],
  );
  assert.ok(
    buttons.every((b) => b.hotkey === undefined),
    "the composer below takes letters, so no action has a hotkey",
  );
  buttons[1]?.press();
  assert.deepEqual(answers.splice(0), [{ resident: { runId: "r1", name: "Librarian" }, action: "pause" }]);
});

test("A paused resident offers Run now and Resume; one at work offers only Pause; the status moves with the clock", () => {
  const paused = residentDetail({ loopState: "paused", pauseReason: "operator pause", nextWakeAt: null });
  assert.ok(read(paused).includes("  Paused · operator pause"));
  assert.deepEqual(
    actionButtons(paused).map((b) => b.label),
    ["Run now", "Resume"],
  );
  const working = residentDetail({ loopState: "working", nextWakeAt: null });
  assert.ok(read(working).includes("  Running"));
  assert.equal(read(working)[1], "✻ Librarian", "a resident at work draws the working glyph");
  assert.deepEqual(
    actionButtons(working).map((b) => b.label),
    ["Pause"],
  );
  assert.ok(read(residentDetail({}, { now: 8 * 60_000 - 20_000 })).includes("  Waiting · next run in 20s"));
});

test("A running resident's detail view shows what it is doing at its live edge, agreeing with its status line", () => {
  const messages = [{ id: "2", role: "assistant" as const, text: "", tools: [{ name: "Read", input: JSON.stringify({ file_path: "/repo/docs/README.md" }) }], ts: 2 }];
  const at = (loopState: "working" | "waiting") => {
    const sections = groupInbox(inbox([item({ taskId: "task-r1", title: "Librarian", resident: { runId: "r1", name: "Librarian" } })]), [resident({ runId: "r1", name: "Librarian", loopState })]);
    const nodes = inboxNodes(snapshot({ sections, chat: chat({ taskId: "task-r1", title: "Librarian", messages, live: { ...WORKING_LIVE, subagents: [] } }) }), 60, actions);
    const header = nodes.find((node) => node.kind === "card");
    return { lines: read(nodes), working: header?.kind === "card" ? header.card.working : undefined };
  };
  const working = at("working");
  assert.ok(working.lines.includes("  Running"));
  assert.ok(working.lines.some((line) => line.startsWith("~ ✻ Working · Read ") && line.endsWith(" · 12m (turning)")), working.lines.join("\n"));
  assert.equal(working.working, true, "the header card's glyph turns too");
  const waiting = at("waiting");
  assert.ok(waiting.lines.includes("~ ◌ Waiting for its next run · 12m"));
  assert.equal(waiting.working, undefined);
});

test("While a resident's action is on its way its buttons dim", () => {
  assert.ok(actionButtons(residentDetail({}, { acting: "r1" })).every((b) => b.dim === true));
  assert.ok(actionButtons(residentDetail()).every((b) => b.dim === undefined));
});

test("Resident actions are drawn only in its detail view, never on the Residents list or under another session", () => {
  assert.deepEqual(actionButtons(inboxNodes(snapshot({ tab: "residents" }), 48, actions)), []);
  assert.deepEqual(actionButtons(inboxNodes(snapshot({ chat: chat({ taskId: "fix", title: "fix-auth-bug" }) }), 48, actions)), []);
});

// ── "Added by Mission Control" ──────────────────────────────────────────────

const LAUNCH_SECTIONS = [
  { id: "standing", label: "Standing instructions", token: "standing instructions", state: "sent" as const, detail: "system prompt · rule for mission-control", bytes: 1_126, text: "Never use an em dash.", format: "text" as const, note: "Carried as the system prompt, so it never appears in the conversation." },
  { id: "skill", label: "Task skill", token: "skill skipped", state: "skipped" as const, detail: "skipped · the file is too large", bytes: null, text: null, format: "markdown" as const, note: ".claude/skills/bugfix/SKILL.md" },
  { id: "context", label: "Task context", token: "task context", state: "absent" as const, detail: "none · task shaping is off", bytes: null, text: null, format: "markdown" as const, note: null },
  { id: "contract", label: "Mission Control", token: "contract", state: "sent" as const, detail: "manifest · bugfix contract", bytes: 3_994, text: "## Task kind contract", format: "text" as const, note: null },
];
const LAUNCH_READ = { sessionId: "w", bytes: 5_120, sections: LAUNCH_SECTIONS };
const LAUNCH_TURN = { id: "1", role: "user" as const, text: "composed", tools: [], ts: 1, presentation: { kind: "launch" as const, displayText: "fix the flaky retry test" } };

function launchNodes(launch: ChatSnapshot["launch"], columns = 80): InboxNode[] {
  return inboxNodes(snapshot({ chat: chat({ taskId: "fix", title: "fix-auth-bug", messages: [LAUNCH_TURN], launch }) }), columns, actions);
}

test("The launch turn reads as the person's request, with the collapsed card under it, sized", () => {
  const nodes = launchNodes({ read: LAUNCH_READ, open: false, section: null });
  const lines = read(nodes);
  const at = lines.indexOf("{prompt:Claude Code}");
  assert.ok(at >= 0, lines.join("\n"));
  assert.match(lines[at + 1] ?? "", /^\[▸ Added by Mission Control.*\]  5\.0 KiB$/);
  const card = nodes.find((node) => node.kind === "launch");
  assert.ok(card?.kind === "launch");
  assert.deepEqual(card.card.parts, [], "collapsed: no rows");
  card.card.summary.press();
  assert.deepEqual(answers.at(-1), { launch: "fix" });
});

const summaryOf = (nodes: readonly InboxNode[]) => {
  const card = nodes.find((node) => node.kind === "launch");
  assert.ok(card?.kind === "launch");
  return card.card.summary.spans ?? [];
};

test("Collapsed, the card names what went wrong first, in amber, then what was sent, and never an absent section", () => {
  const spans = summaryOf(launchNodes({ read: LAUNCH_READ, open: false, section: null }, 160));
  assert.equal(spans.map((part) => part.text).join(""), "▸ Added by Mission Control · skill skipped · standing instructions · contract");
  assert.deepEqual(spans.slice(2).map((part) => part.role), ["waiting", "meta", "meta"]);
});

test("With everything sent, the summary follows the card's order", () => {
  const sections = LAUNCH_SECTIONS.map((section) => ({ ...section, state: "sent" as const, token: { standing: "standing instructions", skill: "bugfix skill", context: "2 context entries", contract: "contract" }[section.id]! }));
  const spans = summaryOf(launchNodes({ read: { ...LAUNCH_READ, sections }, open: false, section: null }, 160));
  assert.equal(spans.map((part) => part.text).join(""), "▸ Added by Mission Control · standing instructions · bugfix skill · 2 context entries · contract");
});

test("A narrow dock cuts the summary from its end, so a problem is still read", () => {
  const text = summaryOf(launchNodes({ read: LAUNCH_READ, open: false, section: null }, 48)).map((part) => part.text).join("");
  assert.equal(text, "▸ Added by Mission Control · skill …");
  const wider = summaryOf(launchNodes({ read: LAUNCH_READ, open: false, section: null }, 60)).map((part) => part.text).join("");
  assert.match(wider, /^▸ Added by Mission Control · skill skipped · .*…$/);
});

test("Opened, the summary line is only the heading: the rows say the rest", () => {
  const spans = summaryOf(launchNodes({ read: LAUNCH_READ, open: true, section: null }));
  assert.equal(spans.map((part) => part.text).join(""), "▾ Added by Mission Control");
});

test("No card is drawn before its contents are being read", () => {
  assert.ok(!launchNodes(null).some((node) => node.kind === "launch"));
});

test("Opened, every section has a row: the ones with something to show are buttons, the absent one is a dim line", () => {
  const nodes = launchNodes({ read: LAUNCH_READ, open: true, section: null });
  const card = nodes.find((node) => node.kind === "launch");
  assert.ok(card?.kind === "launch");
  const rows = card.card.parts.flatMap((part) => (part.kind === "row" ? [part.node] : []));
  assert.deepEqual(rows.map((row) => row.kind), ["button", "button", "text", "button"]);
  const texts = read(rows);
  assert.match(texts[0]!, /^\[▸ Standing instructions\s+system prompt · rule for mission-control\]$/);
  assert.match(texts[1]!, /^\[! Task skill\s+skipped · the file is too large\]$/, "a skipped section is flagged, never only coloured");
  assert.match(texts[2]!, /^· Task context\s+none · task shaping is off$/);
  // The labels line up in one column whatever their length.
  assert.equal(texts[0]!.indexOf("system prompt"), texts[3]!.indexOf("manifest"));
  const skill = rows[1];
  assert.ok(skill?.kind === "button");
  assert.deepEqual(skill.button.spans?.map((part) => part.role), ["waiting", "waiting", "waiting"]);
  skill.button.press();
  assert.deepEqual(answers.at(-1), { launch: "fix", section: "skill" });
});

test("One open section shows its text under its row, then its note", () => {
  const lines = read(launchNodes({ read: LAUNCH_READ, open: true, section: "standing" }));
  const at = lines.findIndex((line) => line.includes("▾ Standing instructions"));
  assert.ok(at >= 0, lines.join("\n"));
  assert.equal(lines[at + 1], "    | Never use an em dash.");
  assert.equal(lines[at + 2], "    ~ Carried as the system prompt, so it never appears in the conversation.");
  assert.ok(lines[at + 3]?.includes("Task skill"), "the next section's row follows");
});

test("The card says when it is being read, and when it could not be", () => {
  assert.ok(read(launchNodes({ read: "loading", open: false, section: null })).some((line) => line === "[▸ Added by Mission Control · reading…]"));
  const failed = read(launchNodes({ read: "failed", open: true, section: null }));
  assert.ok(failed.includes("[▾ Added by Mission Control · couldn't load, press to try again]"), failed.join("\n"));
});

test("A section longer than its budget is cut at a line, saying where the rest is", async () => {
  const { budgeted, LAUNCH_SECTION_CHAR_BUDGET } = await import("../src/modv2/hooks/inbox-launch.ts");
  const long = Array.from({ length: 2_000 }, (_, i) => `line ${i} of the skill`).join("\n");
  const cut = budgeted(long);
  assert.ok(cut.length <= LAUNCH_SECTION_CHAR_BUDGET + 64);
  assert.match(cut, /of the skill\n\n… \(cut here; the rest is in Mission Control\)$/);
  assert.equal(budgeted("short"), "short");
});

// ---- a multi-decision form in Needs you ----

const RETRO_FORM = {
  revisionHash: "h1",
  body: "## memory-one\nFirst memory, in full, with its evidence: the grep wrapper returned zero matches.\n\n### Evidence\nTurn 14.\n\n## memory-two\nSecond memory text.\n\n## memory-three\nThird memory text.",
  decisions: ["memory-one", "memory-two", "memory-three"].map((id) => ({
    id, question: `Commit ${id}?`, allowsText: true,
    options: [{ id: "add", label: "Commit this memory" }, { id: "skip", label: "Skip it" }],
  })),
};
const formItem = (form: typeof RETRO_FORM | undefined) =>
  item({
    taskId: "retro", title: "retro", state: "waiting", changedAt: 0,
    pending: { reviewId: "rf", kind: "plan-decisions", question: "Retro", allowsText: false, dashboardOnly: true, decisions: 3, ...(form ? { form } : {}) },
  });
const formSections = (form: typeof RETRO_FORM | undefined) => groupInbox(inbox([formItem(form)], ["retro"]), []);
const formView = (over: Partial<InboxSnapshot> = {}, form: typeof RETRO_FORM | undefined = RETRO_FORM) =>
  read(inboxNodes(snapshot({ tab: "needs-you", sections: formSections(form), ...over }), 60, actions));

test("a form shows Memory 1 of 3 with the memory's full text and evidence, and the review's own option labels", () => {
  const lines = formView();
  assert.ok(lines.some((l) => l.includes("Memory 1 of 3")));
  assert.ok(lines.some((l) => l.includes("First memory, in full, with its evidence")), "the full text is drawn");
  assert.ok(lines.some((l) => l.includes("Turn 14.")), "its evidence, a subsection, is drawn with it");
  assert.ok(!lines.some((l) => l.includes("Second memory text")), "another memory is not mixed in");
  assert.ok(lines.includes("  [○ Commit this memory]"));
  assert.ok(lines.includes("  [○ Skip it]"));
  assert.ok(lines.includes("  [○ Rewrite]"));
  assert.ok(!lines.some((l) => l.includes("Mission Control ↗")), "no link to the app");
  assert.ok(!lines.some((l) => l.includes("Previous")), "nothing before the first memory");
});

test("Submit is dim until every memory is answered, going back shows the answer, and Rewrite opens the field", () => {
  const answers = new Map<string, { option?: string; text?: string }>([["memory-one", { option: "add" }], ["memory-two", { option: "skip" }]]);
  const progress = (step: number, rewriting = false) => ({ revisionHash: "h1", step, answers, rewriting, drafts: new Map<string, string>() });
  const nodes = (step: number, rewriting = false) =>
    inboxNodes(snapshot({ tab: "needs-you", sections: formSections(RETRO_FORM), forms: new Map([["rf", progress(step, rewriting)]]) }), 60, actions);
  const submit = (step: number) => {
    const card = nodes(step).find((n) => n.kind === "card");
    return (card?.kind === "card" ? card.controls ?? [] : []).flatMap((n) => (n.kind === "button" && n.button.key?.endsWith(":submit") ? [n.button] : []))[0]!;
  };
  assert.equal(submit(1).dim, true);
  assert.match(submit(1).label, /1 left to answer/);
  const second = read(nodes(1));
  assert.ok(second.some((l) => l.includes("Memory 2 of 3")));
  assert.ok(second.includes("  [← Previous memory]") && second.includes("  [Next memory →]"));
  assert.ok(second.includes("  [● Skip it]"), "the chosen option is marked");
  assert.ok(read(nodes(2, true)).includes("  <Write your own wording>"));
  const done = new Map<string, { option?: string; text?: string }>([...answers, ["memory-three", { text: "My wording" }]]);
  const ready = inboxNodes(snapshot({ tab: "needs-you", sections: formSections(RETRO_FORM), forms: new Map([["rf", { revisionHash: "h1", step: 2, answers: done, rewriting: false, drafts: new Map() }]]) }), 60, actions);
  const card = ready.find((n) => n.kind === "card");
  const button = (card?.kind === "card" ? card.controls ?? [] : []).flatMap((n) => (n.kind === "button" && n.button.key?.endsWith(":submit") ? [n.button] : []))[0]!;
  assert.equal(button.dim, undefined);
  assert.equal(button.label, "Submit answers");
});

test("without a form (an older daemon, a multi-select review) the card keeps its link to the dashboard", () => {
  const lines = read(inboxNodes(snapshot({ tab: "needs-you", sections: formSections(undefined) }), 60, actions));
  assert.ok(lines.some((l) => l.includes("plan decisions ↗")), JSON.stringify(lines));
  assert.ok(!lines.some((l) => l.includes("Memory 1 of")));
  const followed = read(inboxNodes(snapshot({ sections: formSections(undefined), chat: chat({ taskId: "retro", title: "retro" }) }), 60, actions));
  assert.ok(followed.includes("Answer in Mission Control ↗ -> http://127.0.0.1:7317/"));
});

test("a followed session with a form sends the person to Needs you, with no link and no controls", () => {
  const nodes = inboxNodes(snapshot({ sections: formSections(RETRO_FORM), chat: chat({ taskId: "retro", title: "retro" }) }), 60, actions);
  const lines = read(nodes);
  assert.ok(lines.includes("Answer it under Needs you."));
  assert.ok(!lines.some((l) => l.includes("Mission Control ↗")));
  assert.deepEqual(nodes.flatMap((n) => (n.kind === "button" ? [n.button.label] : [])), ["← Back to inbox"]);
});

test("sectionFor falls back to the whole review when no heading names the decision", async () => {
  const { sectionFor } = await import("../src/modv2/hooks/inbox-form.ts");
  const body = "# Retro\n\nOne.\n\n## alpha\nA text\n\n## beta\nB text";
  assert.equal(sectionFor(body, { id: "alpha", question: "Commit alpha?" }), "## alpha\nA text");
  assert.equal(sectionFor(body, { id: "gamma", question: "Commit gamma?" }), body);
});

test("a slug that is the start of another heading's slug never shows that other memory", async () => {
  const { sectionFor } = await import("../src/modv2/hooks/inbox-form.ts");
  const body = "## review-evidence-needs-the-pr\nLonger memory\n\n## review-evidence\nShorter memory";
  assert.equal(sectionFor(body, { id: "review-evidence", question: "Commit it?" }), "## review-evidence\nShorter memory");
  assert.equal(sectionFor(body, { id: "review-evidence-needs-the-pr", question: "Commit it?" }), "## review-evidence-needs-the-pr\nLonger memory");
  const twice = "## alpha first\nOne\n\n## alpha second\nTwo";
  assert.equal(sectionFor(twice, { id: "alpha", question: "Commit alpha?" }), twice, "an ambiguous heading shows the whole review");
});

test("Submit is dim and says why while wording is typed but not applied", () => {
  const answers = new Map<string, { option?: string; text?: string }>(RETRO_FORM.decisions.map((d) => [d.id, { option: "add" }]));
  const progress = { revisionHash: "h1", step: 0, answers, rewriting: true, drafts: new Map([["memory-one", "a new wording"]]) };
  const nodes = inboxNodes(snapshot({ tab: "needs-you", sections: formSections(RETRO_FORM), forms: new Map([["rf", progress]]) }), 60, actions);
  const card = nodes.find((n) => n.kind === "card");
  const controls = card?.kind === "card" ? card.controls ?? [] : [];
  const submit = controls.flatMap((n) => (n.kind === "button" && n.button.key?.endsWith(":submit") ? [n.button] : []))[0]!;
  assert.equal(submit.dim, true);
  assert.match(submit.label, /apply your wording first/);
  assert.ok(read(controls).some((l) => l.includes('Press "Use this" for your wording on memory-one')));
});

test("a heading inside a code block never ends or starts a memory, including past a shorter fence inside a longer one", async () => {
  const { sectionFor } = await import("../src/modv2/hooks/inbox-form.ts");
  const body = ["## alpha", "Evidence:", "````md", "```", "## beta", "```", "## beta", "````", "After the block.", "", "## beta", "Beta text"].join("\n");
  const alpha = sectionFor(body, { id: "alpha", question: "Commit alpha?" });
  assert.ok(alpha.includes("After the block."), "the block did not end early, so the text after it is alpha's");
  assert.ok(!alpha.includes("Beta text"));
  assert.equal(sectionFor(body, { id: "beta", question: "Commit beta?" }), "## beta\nBeta text", "the headings inside the block are not memories");
  const tildes = "## alpha\n~~~\n## beta\n~~~\nTail\n\n## beta\nB";
  assert.ok(sectionFor(tildes, { id: "alpha", question: "q" }).includes("Tail"));
});

test("an option's detail is drawn with the controls, so a choice is never made without it", () => {
  const detailed = { ...RETRO_FORM, decisions: RETRO_FORM.decisions.map((d) => ({ ...d, options: d.options.map((o) => (o.id === "skip" ? { ...o, detail: "Nothing is written to the repository." } : o)) })) };
  const lines = formView({}, detailed as typeof RETRO_FORM);
  assert.ok(lines.some((l) => l.includes("Skip it: Nothing is written to the repository.")), lines.join("\n"));
});

test("only a separate workflow row lacks a transcript, even when the task runtime is unknown", () => {
  const taskId = "workflow-run:manual";
  const attention = { cause: "workflow failed", since: 1, need: "failed" as const, stopKey: "manual" };
  const row = item({ taskId, state: "blocked", runtime: null, run: run({ status: "failed", attention }) });
  const task = { ...row, taskId: "finished-task" };
  const sections = groupInbox(inbox([row, task], [taskId, task.taskId]), []);
  const nodes = inboxNodes(snapshot({ tab: "needs-you", sections }), 48, actions);
  const [standalone, finished] = nodes.filter(node => node.kind === "card");
  assert.equal(standalone?.press, null);
  assert.ok(finished?.press);
  finished.press();
  assert.equal(followed.at(-1), task.taskId);
  assert.ok(read(nodes).some(line => line.includes("workflow failed")));
});

const CHORDS = new Map([["mission-key-sessions", "ctrl+s"], ["mission-key-waiting", "ctrl+q"], ["mission-key-launcher", "ctrl+l"]]);
const ONE_PRESS = { chords: CHORDS, sheet: false, onePress: true };
const pressKeyed = (nodes: readonly InboxNode[], key: string): boolean =>
  nodes.some((node) => {
    if (node.kind === "button" && node.button.key === key) return (node.button.press(), true);
    return node.kind === "card" && pressKeyed(node.controls ?? [], key);
  });

test("With one-press shortcuts the pane heads with both ways in and their keys, and Needs you reads Inbox", () => {
  const lines = read(inboxNodes(snapshot({ shortcuts: ONE_PRESS }), 48, actions));
  assert.equal(lines[0], "Sessions ⌃s  ·  Inbox ⌃q");
  assert.ok(lines.includes("[Inbox 1]") && !lines.includes("[Needs you 1]"), lines.join("\n"));
  const off = read(inboxNodes(snapshot({ shortcuts: { chords: CHORDS, sheet: false } }), 48, actions));
  assert.ok(off.includes("[Needs you 1]") && !off.some((line) => line.includes("⌃s")), "off is today's pane");
});

test("An empty Inbox says nothing needs your answer", () => {
  const empty = snapshot({ shortcuts: ONE_PRESS, tab: "needs-you", sections: groupInbox(inbox([]), []) });
  assert.ok(read(inboxNodes(empty, 48, actions)).includes("Nothing needs your answer"));
});

test("The ring lands on the oldest waiting card", () => {
  const sections = groupInbox(inbox([
    item({ taskId: "newer", title: "newer", state: "waiting", changedAt: 500 }),
    item({ taskId: "older", title: "older", state: "waiting", changedAt: 100 }),
  ], ["older", "newer"]), []);
  const first = inboxNodes(snapshot({ tab: "needs-you", sections }), 48, actions).find((node) => node.kind === "card");
  assert.ok(first?.kind === "card");
  assert.equal(landingKey(sections, 48), first.card.key);
  assert.match(first.card.key, /older/);
  assert.equal(landingKey(groupInbox(inbox([]), []), 48), null);
});

const TEN = Array.from({ length: 10 }, (_, i) => `Option ${i + 1}`);
const several = (multiSelect: boolean) =>
  groupInbox(inbox([item({ taskId: "many", title: "many", state: "waiting", pending: { reviewId: "rm", kind: "question", question: "Which?", options: TEN, recommended: "Option 2", ...(multiSelect ? { multiSelect: true as const } : {}), allowsText: false, dashboardOnly: multiSelect } })], ["many"]), []);

test("Everything the question dialog answered is answered in the Inbox: ten options, the recommendation, several picks", () => {
  answers.splice(0);
  const single = read(inboxNodes(snapshot({ shortcuts: ONE_PRESS, tab: "needs-you", sections: several(false) }), 60, actions)).map((line) => line.trim());
  assert.ok(single.includes("[Option 10]") && single.includes("[Option 2 (Recommended)]"), single.join("\n"));

  const nodes = inboxNodes(snapshot({ shortcuts: ONE_PRESS, tab: "needs-you", sections: several(true), picks: new Map([["rm", new Set(["Option 3", "Option 1"])]]) }), 60, actions);
  const lines = read(nodes).map((line) => line.trim());
  assert.ok(lines.includes("[[x] Option 1]") && lines.includes("[[ ] Option 4]") && lines.includes("[Send 2 picked]"), lines.join("\n"));
  assert.ok(pressKeyed(nodes, "answer-send:many"));
  assert.deepEqual(answers.splice(0), [{ taskId: "many", reviewId: "rm", options: ["Option 1", "Option 3"] }]);

  const toggled: string[][] = [];
  const recording = inboxNodes(snapshot({ shortcuts: ONE_PRESS, tab: "needs-you", sections: several(true) }), 60, { ...actions, togglePick: (reviewId, option) => void toggled.push([reviewId, option]) });
  assert.ok(pressKeyed(recording, "pick:many:4"));
  assert.deepEqual(toggled, [["rm", "Option 4"]]);

  const off = read(inboxNodes(snapshot({ tab: "needs-you", sections: several(true) }), 60, actions));
  assert.ok(!off.some((line) => line.includes("Option 1")), "off, a several-pick question stays with the dashboard");
});

test("A recommended option too long for the dock keeps its marker", () => {
  const long = "Rewrite the whole migration so that it can be rolled back one table at a time";
  const sections = groupInbox(inbox([item({ taskId: "long", title: "long", state: "waiting", pending: { reviewId: "rl", kind: "question", question: "Which?", options: [long], recommended: long, allowsText: false, dashboardOnly: false } })], ["long"]), []);
  const label = read(inboxNodes(snapshot({ shortcuts: ONE_PRESS, tab: "needs-you", sections }), 48, actions)).map((line) => line.trim()).find((line) => line.startsWith("[Rewrite"));
  assert.ok(label?.endsWith("(Recommended)]") && label.includes("…"), label);
});

test("A conversation opened from the Inbox lights Sessions, the screen its key closes", () => {
  const lit = (from: ReturnType<typeof snapshot>) => {
    const head = inboxNodes(from, 80, actions)[0];
    assert.ok(head?.kind === "text");
    return head.line.spans.filter((part) => part.role === "strong").map((part) => part.text);
  };
  assert.deepEqual(lit(snapshot({ shortcuts: ONE_PRESS, tab: "needs-you" })), ["Inbox"]);
  assert.deepEqual(lit(snapshot({ shortcuts: ONE_PRESS, tab: "needs-you", chat: chat({ taskId: "fix", title: "fix-auth-bug" }) })), ["Sessions"]);
});

test("A full-width conversation says to press Esc before a combination", () => {
  const followed = snapshot({ shortcuts: ONE_PRESS, chat: chat({ taskId: "fix", title: "fix-auth-bug" }) });
  const full = read(inboxNodes(followed, 80, actions, { full: true }));
  assert.ok(full.includes("Full width: press Esc before ⌃s ⌃q ⌃l"), full.join("\n"));
  assert.ok(full.includes("[← Back to list]"));
  assert.ok(!read(inboxNodes(followed, 80, actions)).some((line) => line.startsWith("Full width")));
});

test("Under one-press shortcuts a retro's memory review stays in the Retro screen, not the Inbox", () => {
  const sections = groupInbox(inbox([item({ taskId: "retro", title: "retro", state: "waiting", pending: { reviewId: "rf", kind: "plan-decisions", question: "Retro", allowsText: false, dashboardOnly: true, retroReview: true } })], ["retro"]), []);
  const lines = read(inboxNodes(snapshot({ shortcuts: ONE_PRESS, tab: "needs-you", sections }), 60, actions));
  assert.ok(lines.includes("Nothing needs your answer") && lines.includes("[Inbox 0]"), lines.join("\n"));
  assert.equal(landingKey(sections, 48), null);
});
