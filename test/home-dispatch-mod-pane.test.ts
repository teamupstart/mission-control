// Headless mode, round 2: the Mission Control pane's Needs you and Tasks tabs. They run against the
// fake host and a stateful fake daemon, so no engine and no model tokens are involved. The adapter's
// own drawing is proved by `home-dispatch-mod-draw.test.ts` and `claude plugin test`
// (src/mod/engine-tests/register.test.ts). Workflows, Residents and chat are in
// `home-dispatch-mod-pane-extras.test.ts`; the role model in `home-dispatch-mod-roles.test.ts`.
import assert from "node:assert/strict";
import test from "node:test";
import { postAnswer } from "../src/mod/client.ts";
import { createPaneController } from "../src/mod/pane/controller.ts";
import { plain, wrap } from "../src/mod/pane/text.ts";
import { FAKE_REPO_ROOT, FAKE_SESSION_ID, createFakeDaemon, createFakeModHost } from "./helpers/home-dispatch-fakes.ts";
import {
  BLOCKED, DIFF, NOW, PLAN, QUESTION, QUESTION_2, QUEUED, READY, READY_NO_PR, RUNNING,
  all, inboxOf, item, rig,
} from "./helpers/pane-rig.ts";

test("Needs you and Tasks render from a seeded inbox, docked at 160 columns", async () => {
  const r = await rig([QUESTION, PLAN, BLOCKED, RUNNING, READY, READY_NO_PR, QUEUED]);
  const needs = r.draw("dock", 160);
  assert.equal(needs.tab, "needs-you");
  assert.deepEqual(needs.buttons.filter((b) => b.group === "tab").map((b) => b.label), ["i Needs you", "t Tasks", "w Workflows", "r Residents"]);
  assert.match(all(needs), /Needs you · 3/);
  const rows = needs.buttons.filter((b) => b.group === "row").map((b) => b.spans!.map((s) => s.text).join(""));
  assert.deepEqual(rows, ['▲ logging cleanup "Granite"', "▲ retry budget", "✗ migration run"]);
  assert.match(all(needs), /asks a question · 1h/);
  assert.match(all(needs), /plan to approve · 30m/);
  assert.match(all(needs), /blocked · 10m/);
  // Only the focused row is open: its question shows, the others stay one line each.
  assert.match(all(needs), /Keep or delete the old logger\?/);
  assert.doesNotMatch(all(needs), /Add a retry budget/);
  assert.doesNotMatch(all(needs), /A reviewer is signed out\./);
  assert.match(needs.text.at(-1)!, /↑↓ move · 1-9 answer/);
  // No task id ever reaches the screen.
  assert.doesNotMatch(all(needs), /mc-q|mc-p|mc-b/);

  await r.fake.press("t Tasks");
  assert.equal(r.ctl.view().tab, "tasks");
  assert.equal(r.fake.state.paneTab, "tasks");
  const tasks = r.draw("dock", 160);
  assert.equal(tasks.tab, "tasks");
  const t = all(tasks);
  assert.match(t, /Tasks +●◌◌◌ 1\/4 slots/);
  assert.match(t, /RUNNING 1/);
  assert.match(t, /READY 2/);
  assert.match(t, /◌ queued 1 · shelved 0/);
  assert.ok(t.indexOf("RUNNING") < t.indexOf("flaky test") && t.indexOf("flaky test") < t.indexOf("READY") && t.indexOf("READY") < t.indexOf("docs sweep"));
  assert.doesNotMatch(t, /logging cleanup|retry budget|migration run/);
  assert.match(t, /● flaky test +\$0\.42 · 4m/);
  assert.match(t, /✓ docs sweep +2h/);
  assert.match(t, /start ✓ > work ● > review ◌ > pr ◌ > merge ◌/);
  assert.match(t, /start ✓ > work ✓ > review ✓ > pr ✓ > merge ◌/);
  assert.match(t, /PR #412 https:\/\/github\.com\/acme\/repo\/pull\/412 · checks passing/);
  assert.match(t, /Finished with no pull request\./);
  assert.ok(tasks.buttons.every((b) => b.group === "tab"));
  assert.doesNotMatch(t, /mc-r|mc-y|mc-n|mc-u/);
});

test("the Tasks stage rail is coloured by stage state and carries a glyph for each", async () => {
  const r = await rig([RUNNING, READY]);
  r.ctl.selectTab("tasks");
  const view = r.draw();
  const rails = view.nodes!.flatMap((n) => (n.kind === "text" && n.line.spans.some((s) => s.text === " > ") ? [n.line.spans] : []));
  assert.equal(rails.length, 2);
  const running = rails[0]!;
  assert.deepEqual(running.filter((s) => /^ [✓●◌✗]$/.test(s.text)).map((s) => [s.text.trim(), s.role]), [["✓", "ready"], ["●", "running"], ["◌", "meta"], ["◌", "meta"], ["◌", "meta"]]);
  assert.deepEqual(running.filter((s) => /^(start|work|review|pr|merge)$/.test(s.text)).map((s) => s.text), ["start", "work", "review", "pr", "merge"]);
});

test("inline at 100 columns: the same content, wrapped and budgeted to the body", async () => {
  const long = item({
    taskId: "mc-w",
    title: "t".repeat(200),
    state: "waiting",
    pending: { reviewId: "rv-w", kind: "question", question: "word ".repeat(80), options: ["Yes"], allowsText: false, dashboardOnly: false },
  });
  const many = Array.from({ length: 9 }, (_, i) => item({ taskId: `mc-run-${i}`, title: `run ${i}`, state: "running", changedAt: NOW - i * 1000 }));
  const r = await rig([long, ...many]);
  const needs = r.draw("inline", 100);
  assert.equal(needs.placement, "inline");
  for (const line of needs.text) assert.ok(line.length <= 140, `line over budget: ${line.length}`);
  assert.equal(needs.lines.filter((l) => l.startsWith("  word")).length, 4);
  assert.equal(r.draw("dock", 100).lines.filter((l) => l.startsWith("  word")).length, 5);

  r.ctl.selectTab("tasks");
  const tasks = r.draw("inline", 100);
  assert.equal(tasks.lines.filter((l) => l.startsWith("● run ")).length, 4);
  assert.match(all(tasks), /\+5 more in the dashboard/);
  assert.equal(r.draw("dock", 160).lines.filter((l) => l.startsWith("● run ")).length, 9);
});

test("tab hotkeys are i, t, w and r, all four always drawn", async () => {
  const r = await rig([QUESTION, RUNNING]);
  const view = r.draw();
  assert.deepEqual(view.buttons.filter((b) => b.group === "tab").map((b) => b.hotkey), ["i", "t", "w", "r"]);
  await r.fake.press("t Tasks");
  assert.equal(r.draw().tab, "tasks");
  await r.fake.press("i Needs you");
  assert.equal(r.draw().tab, "needs-you");
  assert.deepEqual(r.fake.state.paneTab, "needs-you");
  r.ctl.selectTab("workflows");
  assert.equal(r.ctl.view().tab, "workflows");
  r.ctl.selectTab("needs-you");
  // The band's `1` button writes the same state key; the controller follows it without writing back.
  r.ctl.selectTab("tasks");
  r.ctl.selectTab("needs-you", { persist: false });
  assert.equal(r.ctl.view().tab, "needs-you");
});

test("the active tab is the primary button and the others are dim", async () => {
  const r = await rig([QUESTION]);
  const tabs = r.draw().buttons.filter((b) => b.group === "tab");
  assert.deepEqual(tabs.map((b) => [b.label, b.primary === true, b.dim === true]), [["i Needs you", true, false], ["t Tasks", false, true], ["w Workflows", false, true], ["r Residents", false, true]]);
});

test("answering expands in place: digits answer the open item, and focus moves to the next one", async () => {
  const r = await rig([QUESTION, QUESTION_2, RUNNING]);
  const view = r.draw();
  const kinds = view.nodes!.filter((n) => n.kind !== "text").map((n) => (n.kind === "button" ? `button:${n.button.group}` : "input"));
  assert.deepEqual(kinds, ["button:tab", "button:tab", "button:tab", "button:tab", "button:row", "button:action", "button:action", "button:action", "input", "button:row"]);
  const options = view.buttons.filter((b) => b.group === "action");
  assert.deepEqual(options.map((b) => [b.label, b.hotkey]), [["1 Keep", "1"], ["2 Delete", "2"], ["c chat", "c"]]);
  assert.equal(view.buttons.find((b) => b.group === "row")!.autoFocus, true);
  assert.equal(view.inputs?.[0]?.placeholder, "Or write an answer");

  await r.fake.press("2 Delete");
  assert.deepEqual(r.posts, [{ action: "answer", sessionId: FAKE_SESSION_ID, cwd: FAKE_REPO_ROOT, taskId: "mc-q", reviewId: "rv-q", option: "Delete" }]);
  // Focus moved to the next item, and the engine's ring was asked to follow it.
  assert.equal(r.ctl.view().selected?.taskId, "mc-q2");
  assert.deepEqual(r.focused, ["row:mc-q2"]);
  const after = r.draw();
  assert.match(all(after), /✓ Sent to "logging cleanup": Delete/);
  assert.match(all(after), /Needs you · 1/);
  assert.match(all(after), /Rename the key everywhere\?/);
  assert.deepEqual(after.buttons.filter((b) => b.group === "action").map((b) => b.label), ["1 Yes", "2 No", "c chat"]);
  await r.fake.press("1 Yes");
  assert.equal(r.posts.at(-1)!.option, "Yes");
  assert.match(all(r.draw()), /Nothing needs you right now\./);
  await r.fake.press("t Tasks");
  assert.match(all(r.draw()), /● logging cleanup/);
});

test("the focus ring moving onto a row, or an answer button inside it, opens that row", async () => {
  const r = await rig([QUESTION, QUESTION_2]);
  r.draw();
  assert.equal(r.ctl.focused()?.taskId, "mc-q");
  r.ctl.focusKey("row:mc-q2");
  assert.equal(r.ctl.focused()?.taskId, "mc-q2");
  assert.match(all(r.draw()), /Rename the key everywhere\?/);
  // A focus on an answer button belongs to its own row and leaves the open row alone.
  r.ctl.focusKey("act:mc-q2:1");
  assert.equal(r.ctl.focused()?.taskId, "mc-q2");
  r.ctl.focusKey("row:mc-q");
  assert.equal(r.ctl.focused()?.taskId, "mc-q");
  // An unknown key is ignored.
  r.ctl.focusKey("somewhere:else");
  assert.equal(r.ctl.focused()?.taskId, "mc-q");
});

test("a settled answer hides the item at once, even before the daemon's list catches up", async () => {
  const r = await rig([QUESTION, PLAN]);
  // The daemon accepts the answer but its inbox is slow to change.
  r.daemon.override("GET /dispatch/inbox", () => ({ body: inboxOf([QUESTION, PLAN]) }));
  await r.core.tick();
  r.draw();
  await r.ctl.answer({ taskId: "mc-q", reviewId: "rv-q" }, { option: "Keep" });
  const rows = r.draw().buttons.filter((b) => b.group === "row");
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.spans!.map((s) => s.text).join(""), /retry budget/);
});

test("writing an answer sends the text; an empty answer sends nothing", async () => {
  const r = await rig([QUESTION]);
  const input = r.draw().inputs![0]!;
  await input.onSubmit("   ");
  assert.equal(r.posts.length, 0);
  assert.match(all(r.draw()), /✗ Write an answer first\./);
  input.onInput("Delete it, but keep the audit lines.");
  assert.equal(r.ctl.view().draft, "Delete it, but keep the audit lines.");
  assert.equal(r.draw().inputs![0]!.value, "Delete it, but keep the audit lines.");
  await r.draw().inputs![0]!.onSubmit("Delete it, but keep the audit lines.");
  assert.deepEqual(r.posts, [{ action: "answer", sessionId: FAKE_SESSION_ID, cwd: FAKE_REPO_ROOT, taskId: "mc-q", reviewId: "rv-q", text: "Delete it, but keep the audit lines." }]);
  assert.match(all(r.draw()), /✓ Sent to "logging cleanup": Delete it, but keep the audit lines\./);
  assert.equal(r.ctl.view().draft, "");
});

test("a refused answer keeps what was typed and says why", async () => {
  const r = await rig([QUESTION]);
  r.answerWith(() => ({ status: 400, body: { error: "this question takes an option, not text" } }));
  r.draw().inputs![0]!.onInput("free text");
  await r.draw().inputs![0]!.onSubmit("free text");
  const view = r.draw();
  assert.match(all(view), /✗ this question takes an option, not text Nothing was sent\./);
  assert.equal(view.inputs![0]!.value, "free text");
  assert.equal(r.ctl.needsYou().length, 1);
});

test("plan approval is a focused primary button confirmed with Enter, with no hotkey, and sends the revision it showed", async () => {
  const r = await rig([PLAN]);
  const view = r.draw();
  const approve = view.buttons.find((b) => b.label === "Approve rev rev01234");
  assert.ok(approve);
  assert.equal(approve.hotkey, undefined);
  assert.equal(approve.primary, true);
  // It is the button that takes focus when the pane does, and the only one: Enter on it confirms.
  assert.deepEqual(view.buttons.filter((b) => b.autoFocus).map((b) => b.label), ["Approve rev rev01234"]);
  assert.match(all(view), /Revision rev01234/);
  assert.match(all(view), /Add a retry budget of three attempts/);
  assert.match(view.text.at(-1)!, /Enter approve · m changes/);
  await r.fake.press("Approve rev rev01234");
  assert.deepEqual(r.posts, [{ action: "approve_plan", sessionId: FAKE_SESSION_ID, cwd: FAKE_REPO_ROOT, taskId: "mc-p", reviewId: "rv-p", revisionHash: REVISION_HASH }]);
  assert.match(all(r.draw()), /✓ Sent to "retry budget": approved rev0123456789abcdef/);
  assert.equal(r.ctl.needsYou().length, 0);
});
const REVISION_HASH = "rev0123456789abcdef";

test("a stale revision is refused and shown as such: nothing is sent and the new revision is named", async () => {
  const r = await rig([PLAN]);
  const drawn = r.draw();
  const approve = drawn.buttons.find((b) => b.label.startsWith("Approve rev"))!;
  const revised = item({ ...PLAN, pending: { ...PLAN.pending!, revisionHash: "newrev9876543210" } });
  r.state.inbox = inboxOf([revised]);
  await r.core.tick();
  await approve.press();
  assert.equal(r.posts.length, 0);
  const view = r.draw();
  assert.match(all(view), /✗ The plan changed since you read it\. Revision newrev98 is now shown\. Review it, then approve\. Nothing was sent\./);
  assert.ok(view.buttons.some((b) => b.label === "Approve rev newrev98"));
});

test("a stale revision the daemon catches is refused too, with its own reason", async () => {
  const r = await rig([PLAN]);
  r.draw();
  r.answerWith(() => ({ status: 409, body: { error: "the plan changed; show the new revision before approving" } }));
  await r.fake.press("Approve rev rev01234");
  assert.match(all(r.draw()), /✗ the plan changed; show the new revision before approving Nothing was sent\./);
  assert.equal(r.ctl.needsYou().length, 1);
});

test("a question replaced while open clears what was typed and says so", async () => {
  const r = await rig([QUESTION]);
  r.draw();
  r.ctl.select("mc-q");
  r.draw().inputs![0]!.onInput("half an answer");
  const replaced = item({ ...QUESTION, pending: { ...QUESTION.pending!, reviewId: "rv-q9", question: "Which logger do you want?" } });
  r.state.inbox = inboxOf([replaced]);
  await r.core.tick();
  r.ctl.focusKey("row:mc-q");
  const view = r.draw();
  assert.equal(view.inputs![0]!.value, "");
  assert.match(all(view), /Which logger do you want\?/);
  await r.fake.press("1 Keep");
  assert.equal(r.posts[0]!.reviewId, "rv-q9");
});

test("request changes is on m, opens a field, and sends the text for the plan", async () => {
  const r = await rig([PLAN]);
  assert.equal(r.draw().inputs?.length, 0);
  await r.fake.press("m Request changes");
  const view = r.draw();
  assert.equal(view.inputs![0]!.placeholder, "What should change?");
  await view.inputs![0]!.onSubmit("  ");
  assert.equal(r.posts.length, 0);
  assert.match(all(r.draw()), /✗ Say what should change first\./);
  await r.draw().inputs![0]!.onSubmit("Make it five attempts.");
  assert.deepEqual(r.posts, [{ action: "request_changes", sessionId: FAKE_SESSION_ID, cwd: FAKE_REPO_ROOT, taskId: "mc-p", reviewId: "rv-p", text: "Make it five attempts." }]);
  assert.match(all(r.draw()), /✓ Sent to "retry budget": Make it five attempts\./);
});

test("review decisions are read-only with a pointer to the dashboard, and the pane never sends them", async () => {
  const r = await rig([DIFF, BLOCKED]);
  assert.equal(r.draw().buttons.filter((b) => b.group === "row").length, 2);
  r.ctl.select("mc-d");
  const view = r.draw();
  assert.match(all(view), /Two files changed in the exporter\./);
  assert.match(all(view), /Decide this in the Mission Control dashboard; it is not sent from here\./);
  assert.match(all(view), /Open: http:\/\/127\.0\.0\.1:7317\/review\/rv-d/);
  assert.deepEqual(view.buttons.map((b) => b.group), ["tab", "tab", "tab", "tab", "row", "row"]);
  assert.equal(view.inputs?.length, 0);
  r.ctl.select("mc-b");
  const blocked = r.draw();
  assert.match(all(blocked), /A reviewer is signed out\./);
  assert.match(all(blocked), /Decide this in the Mission Control dashboard/);
  assert.deepEqual(blocked.buttons.map((b) => b.group), ["tab", "tab", "tab", "tab", "row", "row"]);
  assert.equal(r.posts.length, 0);
});

test("empty inbox, and before the first poll", async () => {
  const empty = await rig([RUNNING]);
  const needs = empty.draw();
  assert.match(all(needs), /Needs you · 0/);
  assert.match(all(needs), /Nothing needs you right now\./);
  const none = await rig([QUESTION]);
  none.draw();
  await none.fake.press("t Tasks");
  assert.match(all(none.draw()), /No running, ready or queued tasks\./);

  const down = createFakeModHost();
  const ctl = createPaneController({ host: down.host, sessionId: "s", cwd: "/r", getInbox: () => null, refresh: async () => {}, redraw: () => {} });
  const view = down.drawPane({ tab: "needs-you", placement: "dock", bodyColumns: 80, ctl });
  assert.match(all(view), /Waiting for Mission Control\./);
  assert.match(all(down.drawPane({ tab: "tasks", placement: "dock", bodyColumns: 80, ctl })), /Waiting for Mission Control\./);
});

test("worker text is plain text: escape sequences and control codes never reach the draw", async () => {
  const hostile = item({
    taskId: "mc-h",
    title: "clean\u001b]0;pwned\u0007 up\u001b[31m red\u001b[0m",
    callSign: "Gra\u001b[2Jnite",
    state: "waiting",
    pending: { reviewId: "rv-h", kind: "question", question: "Run \u001b[2Jthis?\u0007\r\nNow", options: ["\u001b[1mYes"], allowsText: false, dashboardOnly: false },
  });
  const r = await rig([hostile, RUNNING]);
  const needs = r.draw();
  await r.fake.press("t Tasks");
  const tasks = r.draw();
  for (const v of [needs, tasks]) {
    const everything = [...v.text, ...v.buttons.map((b) => b.label)].join("\n");
    assert.ok(![...everything].some((c) => c === "\u001b" || c === "\u0007" || c === "\r"));
  }
  assert.match(all(needs), /Run this\?\n  Now/);
  assert.match(all(needs), /clean up red "Granite"/);
  assert.ok(needs.buttons.some((b) => b.label === "1 Yes"));
  assert.equal(plain("a\u001b[31mb"), "ab");
  assert.deepEqual(wrap("abcdefghijklmnopqrstuvwxyz".repeat(2), 20).map((l) => l.length), [20, 20, 12]);
});

test("the small widget form draws one summary line", async () => {
  const r = await rig([QUESTION, RUNNING]);
  const view = r.draw("widget", 24);
  assert.deepEqual(view.lines, ["1 waiting · 1 running"]);
  assert.deepEqual(view.buttons, []);
});

test("an answer posted while the daemon is down says nothing was sent", async () => {
  const r = await rig([QUESTION]);
  r.draw();
  r.daemon.setDown(true);
  await r.fake.press("1 Keep");
  assert.match(all(r.draw()), /✗ Mission Control is not running, so nothing was sent\./);
  assert.equal(r.ctl.needsYou().length, 1);
});

test("the client tells a refused answer from the flag being off", async () => {
  const daemon = createFakeDaemon();
  const fake = createFakeModHost({ daemon });
  const body = { action: "answer", sessionId: "s", taskId: "t", reviewId: "r", option: "x" } as const;
  daemon.override("POST /dispatch/answers", () => ({ status: 404, body: { error: "no such review" } }));
  assert.deepEqual(await postAnswer(fake.host, body), { kind: "error", status: 404, message: "no such review" });
  daemon.override("POST /dispatch/answers", () => ({ status: 404, body: { error: "This feature is disabled.", feature: "headless-mode" } }));
  assert.deepEqual(await postAnswer(fake.host, body), { kind: "off" });
});

test("a refused token and the flag turning off each say nothing was sent, and the ask stays", async () => {
  const r = await rig([QUESTION]);
  r.draw();
  r.answerWith(() => ({ status: 401, body: { error: "bad token" } }));
  await r.fake.press("1 Keep");
  let view = r.draw();
  assert.match(all(view), /✗ Mission Control refused this session's token\. Run `mctl doctor`\. Nothing was sent\./);
  assert.doesNotMatch(all(view), /✓ Sent/);
  assert.equal(r.ctl.needsYou().length, 1);
  assert.ok(view.buttons.some((b) => b.label === "1 Keep"));

  r.answerWith(() => ({ status: 404, body: { error: "This feature is disabled.", feature: "headless-mode" } }));
  await r.fake.press("1 Keep");
  view = r.draw();
  assert.match(all(view), /✗ Mission Control's headless mode is off, so nothing was sent\./);
  assert.doesNotMatch(all(view), /✓ Sent/);
  assert.equal(r.ctl.needsYou().length, 1);
  assert.equal(r.posts.length, 0);
});

test("pressing twice while an answer is in flight sends exactly one", async () => {
  const r = await rig([QUESTION]);
  r.draw();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const seen: unknown[] = [];
  r.answerWith(async (request) => {
    seen.push(request.body);
    await held;
    const body = request.body as Record<string, unknown>;
    return { body: { reviewId: body.reviewId, taskId: body.taskId, sent: "Keep", at: NOW } };
  });
  const first = r.fake.press("1 Keep");
  const second = r.fake.press("1 Keep");
  await second;
  assert.equal(seen.length, 1);
  assert.equal(r.ctl.view().busy, true);
  release();
  await first;
  assert.equal(seen.length, 1);
  assert.equal(r.ctl.view().busy, false);
  assert.match(all(r.draw()), /✓ Sent to "logging cleanup": Keep/);
});

test("a plan revised under the same review clears request-changes feedback written for the old revision", async () => {
  const r = await rig([PLAN]);
  r.draw();
  await r.fake.press("m Request changes");
  r.draw().inputs![0]!.onInput("Make it five attempts.");
  r.state.inbox = inboxOf([item({ ...PLAN, pending: { ...PLAN.pending!, revisionHash: "newrev9876543210", summary: "Now with backoff." } })]);
  await r.core.tick();
  const view = r.draw();
  assert.match(all(view), /✗ This ask changed while it was open\./);
  assert.match(all(view), /Now with backoff\./);
  assert.equal(view.inputs?.length, 0);
  assert.equal(r.ctl.view().draft, "");
  assert.equal(r.ctl.view().changing, false);
  assert.ok(view.buttons.some((b) => b.label === "Approve rev newrev98"));
  assert.equal(r.posts.length, 0);
});

test("request changes drawn for one revision is refused when the plan was revised before Submit", async () => {
  const r = await rig([PLAN]);
  r.draw();
  await r.fake.press("m Request changes");
  const stale = r.draw().inputs![0]!;
  // A poll replaces the plan under the same review; no draw happens before the person submits.
  r.state.inbox = inboxOf([item({ ...PLAN, pending: { ...PLAN.pending!, revisionHash: "newrev9876543210" } })]);
  await r.core.tick();
  await stale.onSubmit("Make it five attempts.");
  assert.equal(r.posts.length, 0);
  assert.match(all(r.draw()), /The plan changed since you read it/);
});

test("inline Needs you: a count line, the focused item expanded even past the row budget, and +N more for the rest", async () => {
  const waiting = Array.from({ length: 7 }, (_, i) =>
    item({
      taskId: `mc-w${i}`, title: `ask ${i}`, state: "waiting", changedAt: NOW - (7 - i) * 60_000,
      pending: { reviewId: `rv-w${i}`, kind: "question", question: `Question number ${i}?`, options: ["Yes", "No"], allowsText: false, dashboardOnly: false },
    }));
  const r = await rig(waiting);
  const rowNames = (view: ReturnType<typeof r.draw>): string[] => view.buttons.filter((b) => b.group === "row").map((b) => b.spans!.map((s) => s.text).join(""));

  // The first item is open: four rows (the inline budget), the count line, and the other three summarised.
  const first = r.draw("inline", 80);
  assert.match(all(first), /Needs you · 7/);
  assert.deepEqual(rowNames(first), ["▲ ask 0", "▲ ask 1", "▲ ask 2", "▲ ask 3"]);
  assert.match(all(first), /Question number 0\?/);
  assert.match(all(first), /\+3 more in the dashboard/);

  // Focus the sixth item, which is past the budget (the way `/mission-dispatch {task}` opens one): it still
  // draws, expanded, and the summary counts what is left.
  r.ctl.select("mc-w5");
  const view = r.draw("inline", 80);
  assert.deepEqual(rowNames(view), ["▲ ask 0", "▲ ask 1", "▲ ask 2", "▲ ask 3", "▲ ask 5"]);
  assert.match(all(view), /Question number 5\?/);
  assert.doesNotMatch(all(view), /Question number 0\?/, "only the focused item is open");
  assert.deepEqual(view.buttons.filter((b) => b.group === "action").map((b) => b.label), ["1 Yes", "2 No", "c chat"]);
  assert.match(all(view), /Needs you · 7/);
  assert.match(all(view), /\+2 more in the dashboard/);
  assert.equal(view.text.filter((line) => line.startsWith("+")).length, 1, "one summary line, not one per hidden item");

  // The dock form has room for all of them and no summary; the open item still answers.
  const dock = r.draw("dock", 120);
  assert.equal(rowNames(dock).length, 7);
  assert.doesNotMatch(all(dock), /more in the dashboard/);
  await r.fake.press("2 No");
  assert.equal(r.posts.at(-1)!.taskId, "mc-w5");
  assert.equal(r.posts.at(-1)!.option, "No");
});

test("Tasks respects the row budget across sections: a spent budget folds the next section into +N more", async () => {
  const running = Array.from({ length: 6 }, (_, i) => item({ taskId: `mc-tr${i}`, title: `running ${i}`, state: "running", changedAt: NOW - i * 1000 }));
  const ready = Array.from({ length: 2 }, (_, i) => item({ taskId: `mc-ty${i}`, title: `ready ${i}`, state: "ready", changedAt: NOW - i * 1000 }));
  const r = await rig([...running, ...ready]);
  r.ctl.selectTab("tasks");
  const inline = r.draw("inline", 100);
  const t = all(inline);
  assert.equal(inline.lines.filter((l) => l.startsWith("● running ")).length, 4, "the inline budget of four is spent on RUNNING");
  assert.match(t, /READY 2/, "READY still says how many there are");
  assert.equal(inline.lines.filter((l) => l.startsWith("✓ ready ")).length, 0, "and draws none of them");
  assert.deepEqual(inline.lines.filter((line) => line.startsWith("+")), ["+4 more in the dashboard"]);
  assert.match(t, /READY 2\n\+4 more in the dashboard/);
  // With room, the same inbox draws everything and no summary.
  const dock = r.draw("dock", 160);
  assert.equal(dock.lines.filter((l) => l.startsWith("✓ ready ")).length, 2);
  assert.doesNotMatch(all(dock), /more in the dashboard/);
});

test("the ring starts on the open row, not the first one, when the open item is further down the list", async () => {
  const items = [0, 1, 2].map((i) =>
    item({
      taskId: `mc-f${i}`, title: `focus ${i}`, state: "waiting", changedAt: NOW - (3 - i) * 60_000,
      pending: { reviewId: `rv-f${i}`, kind: "question", question: `Q${i}?`, options: ["Yes", "No"], allowsText: false, dashboardOnly: false },
    }));
  const r = await rig(items);
  const focusedRows = (view: ReturnType<typeof r.draw>): string[] => view.buttons.filter((b) => b.autoFocus).map((b) => b.key ?? b.label);
  assert.deepEqual(focusedRows(r.draw()), ["row:mc-f0"], "the first item open: the ring starts on its row");
  // The person opens the third item (the engine's focus event): every later draw starts the ring there.
  r.ctl.focusKey("row:mc-f2");
  assert.deepEqual(focusedRows(r.draw()), ["row:mc-f2"]);
  assert.deepEqual(focusedRows(r.draw("inline", 80)), ["row:mc-f2"]);
  // A plan still wins: its primary button is where Enter lands.
  const withPlan = await rig([items[0]!, PLAN]);
  withPlan.ctl.select("mc-p");
  assert.deepEqual(withPlan.draw().buttons.filter((b) => b.autoFocus).map((b) => b.label), ["Approve rev rev01234"]);
});

test("an unsigned plan and a diff without pane actions offer only the movement hint", async () => {
  for (const row of [PLAN, DIFF]) {
    const pending = { ...row.pending!, dashboardOnly: false, revisionHash: undefined };
    const r = await rig([item({ ...row, pending })]);
    const view = r.draw();
    assert.equal(view.lines.at(-1), "↑↓ move");
    assert.ok(!view.buttons.some((button) => button.hotkey === "c"));
  }
});
