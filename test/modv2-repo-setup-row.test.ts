import assert from "node:assert/strict";
import test from "node:test";
import { displayWidth } from "../src/shared/display-width.ts";
import { repoSetupCopy, repoSetupReceipt } from "../src/shared/repo-setup.ts";
import {
  CANNED_REGISTRATION,
  CANNED_REGISTRATION_WITH_REPO_SETUP,
  CANNED_REPO_SETUP_ANSWER,
  FAKE_REPO_NAME,
} from "./helpers/home-dispatch-fakes.ts";
import {
  NO_ANSWER,
  QUIET_DAYS,
  REPO_SETUP_HOTKEYS,
  TOKEN_REFUSED,
  REPO_SETUP_OFF_LINE,
  BUTTON_CHROME,
  ROW_GAP,
  ROW_INDENT,
  besideColumns,
  ROW_NONE,
  failedLine,
  uncertainLine,
  safeLine,
  noReceipt,
  readRepoSetupReply,
  repoSetupRowModel,
  rowEnded,
  rowOnRender,
  rowPendingRead,
  rowPressed,
  rowRegistered,
  rowSettled,
  type RepoSetupRowState,
} from "../src/modv2/hooks/repo-setup-row.ts";
import { drawRepoSetupRow, type RepoSetupRowElements } from "../src/modv2/hooks/repo-setup-row-draw.ts";

const block = CANNED_REGISTRATION_WITH_REPO_SETUP.repoSetup!;
const copy = repoSetupCopy({ repoName: block.repoName, reasons: block.reasons });
const CLOSED = { dialogOpen: false, columns: 100 };

/** The state after the block arrived and the row was drawn once. */
function shown(): RepoSetupRowState {
  return rowOnRender(rowRegistered(ROW_NONE, CANNED_REGISTRATION_WITH_REPO_SETUP), CLOSED).state;
}

test("no block gives no row", () => {
  const state = rowRegistered(ROW_NONE, CANNED_REGISTRATION);
  assert.deepEqual(state, ROW_NONE);
  assert.equal(rowOnRender(state, CLOSED).row, null);
});

test("a block gives the row: the daemon's line, and each label the shared copy's after its key letter", () => {
  const { row, state } = rowOnRender(rowRegistered(ROW_NONE, CANNED_REGISTRATION_WITH_REPO_SETUP), CLOSED);
  assert.equal(state.phase, "shown");
  assert.ok(row);
  assert.equal(row.line, block.line);
  assert.deepEqual(row.buttons.map((b) => [b.choice, b.hotkey, b.label]), [
    ["start", "s", `s ${copy.start}`],
    ["later", "h", `h ${copy.later} (7 days)`],
    ["never", "n", `n ${copy.never}`],
  ]);
  assert.deepEqual(row.buttons.map((b) => b.label.slice(2)), ["Start agent setup", "Not now (7 days)", "Never for this repository"]);
  assert.equal(QUIET_DAYS, 7, "Not now's duration is the contract's quiet period");
});

test("Not now is on h, not the banner's l, and no two choices share a key", () => {
  assert.deepEqual(REPO_SETUP_HOTKEYS, { start: "s", later: "h", never: "n" });
  for (const taken of ["i", "l", "a", "w", "r", "1", "2", "3", "4", "5", "6"]) {
    assert.ok(!Object.values(REPO_SETUP_HOTKEYS).includes(taken), `${taken} is the banner's or the menu's`);
  }
});

test("nothing is drawn while the start dialog is open; the first render after it draws the row", () => {
  const waiting = rowRegistered(ROW_NONE, CANNED_REGISTRATION_WITH_REPO_SETUP);
  const open = rowOnRender(waiting, { dialogOpen: true, columns: 100 });
  assert.equal(open.row, null);
  assert.equal(open.state.phase, "waiting");
  const closed = rowOnRender(open.state, CLOSED);
  assert.ok(closed.row);
  assert.equal(closed.state.phase, "shown");
});

test("while shown the row is returned on every render, and null once gone, with no way back in the process", () => {
  let state = shown();
  for (let i = 0; i < 3; i++) {
    const drawn = rowOnRender(state, CLOSED);
    assert.ok(drawn.row, `render ${i}`);
    state = drawn.state;
  }
  const gone = rowEnded(state);
  assert.equal(gone.phase, "gone");
  assert.equal(rowOnRender(gone, CLOSED).row, null);
  // A `/clear` registers a new session id, and the daemon may send a block for it: the row stays gone.
  assert.equal(rowRegistered(gone, CANNED_REGISTRATION_WITH_REPO_SETUP).phase, "gone");
  assert.equal(rowPressed(gone, "start").post, null);
});

test("a choice the daemon answered ends the row; a failure leaves it shown for another press", () => {
  const pressed = rowPressed(shown(), "later");
  assert.equal(pressed.post, "later");
  // A second press while the first is on its way posts nothing more.
  assert.equal(rowPressed(pressed.state, "later").post, null);
  const failed = rowSettled(pressed.state, { kind: "failed", line: "x" });
  assert.deepEqual([failed.phase, failed.phase === "shown" && failed.posting], ["shown", null]);
  assert.ok(rowOnRender(failed, CLOSED).row);
  assert.equal(rowPressed(failed, "later").post, "later");
  assert.equal(rowSettled(pressed.state, { kind: "answered", receipt: "r" }).phase, "gone");
  assert.equal(rowSettled(pressed.state, { kind: "off", line: "o" }).phase, "gone");
});

test("a registration that says repoSetupPending waits for the one read: its block draws the row, no block ends the row's life", () => {
  const pending = rowRegistered(ROW_NONE, { ...CANNED_REGISTRATION, repoSetupPending: true });
  assert.deepEqual(pending, { phase: "pending" });
  assert.equal(rowOnRender(pending, CLOSED).row, null, "nothing is drawn while the read is on its way");
  // The read's block draws the row exactly as a registration's would.
  const drawn = rowOnRender(rowPendingRead(pending, block), CLOSED);
  assert.ok(drawn.row);
  assert.equal(drawn.row.line, block.line);
  assert.equal(drawn.state.phase, "shown");
  // No block (hide, unfinished, expired, the preview off, or no answer): the read is made once, so the row is done.
  assert.equal(rowPendingRead(pending, null).phase, "gone");
  // A pending registration answered again, or with a block later, changes nothing until the read answers.
  assert.deepEqual(rowRegistered(pending, CANNED_REGISTRATION_WITH_REPO_SETUP), pending);
});

test("the first prompt while the pending read is on its way ends the row: the read's block, arriving after, draws nothing", () => {
  const pending = rowRegistered(ROW_NONE, { ...CANNED_REGISTRATION, repoSetupPending: true });
  const gone = rowEnded(pending);
  assert.equal(gone.phase, "gone");
  assert.equal(rowPendingRead(gone, block).phase, "gone");
  assert.equal(rowOnRender(rowPendingRead(gone, block), CLOSED).row, null);
  // A read answered for a state that is not pending (a block already drawn) changes nothing.
  const shown = rowOnRender(rowRegistered(ROW_NONE, CANNED_REGISTRATION_WITH_REPO_SETUP), CLOSED).state;
  assert.equal(rowPendingRead(shown, null), shown);
});

test("the first prompt before the row was drawn still ends it", () => {
  const waiting = rowRegistered(ROW_NONE, CANNED_REGISTRATION_WITH_REPO_SETUP);
  assert.equal(rowEnded(waiting).phase, "gone");
});

test("a first prompt sent before the registration answered: the block that arrives after it draws nothing", () => {
  const prompted = rowEnded(ROW_NONE);
  assert.equal(prompted.phase, "gone");
  const answered = rowRegistered(prompted, CANNED_REGISTRATION_WITH_REPO_SETUP);
  assert.equal(answered.phase, "gone");
  assert.equal(rowOnRender(answered, CLOSED).row, null);
});

const LABELS = ["s Start agent setup", "h Not now (7 days)", "n Never for this repository"];
/** The band the line and the three `[ label ]` buttons need side by side, counted by hand. */
const BOUNDARY = ROW_INDENT + displayWidth(block.line) + LABELS.reduce((sum, label) => sum + ROW_GAP + label.length + BUTTON_CHROME, 0);

test("the buttons sit beside the line exactly when the band holds the line and all three, else all three go under it", () => {
  assert.equal(besideColumns(block.line, LABELS), BOUNDARY);
  assert.ok(BOUNDARY > 100, "a 100-column band cannot hold them side by side");
  assert.equal(repoSetupRowModel(block, BOUNDARY).layout, "beside");
  assert.equal(repoSetupRowModel(block, BOUNDARY + 40).layout, "beside");
  assert.equal(repoSetupRowModel(block, BOUNDARY - 1).layout, "under");
  assert.equal(repoSetupRowModel(block, 100).layout, "under");
});

test("a narrow band never clips what is missing or shortens a label: the line and the labels stay whole", () => {
  for (const columns of [BOUNDARY, BOUNDARY - 1, 100, 40, 30, 12]) {
    const row = repoSetupRowModel(block, columns);
    assert.equal(row.line, block.line, `${columns}`);
    assert.ok(row.line.includes("no AGENTS.md · no memory index"), `${columns}: what is missing stays`);
    assert.ok(!row.line.endsWith("…"));
    assert.deepEqual(row.buttons.map((b) => b.label), LABELS, `${columns}`);
  }
  assert.equal(safeLine("bad\u001b[2Jname is not set up"), "bad\\u001b[2Jname is not set up", "a terminal escape is written out");
});

test("every answer with a receipt is shown as the daemon wrote it", () => {
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, { status: 200, text: JSON.stringify(CANNED_REPO_SETUP_ANSWER) }), { kind: "answered", receipt: CANNED_REPO_SETUP_ANSWER.receipt });
  const openPr = repoSetupReceipt({ kind: "open-pr", repoName: FAKE_REPO_NAME, url: "https://github.com/acme/repo/pull/7" });
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, { status: 409, text: JSON.stringify({ error: "open", kind: "open-pr", url: "https://github.com/acme/repo/pull/7", receipt: openPr }) }), { kind: "answered", receipt: openPr });
  const unavailable = repoSetupReceipt({ kind: "unavailable", repoName: FAKE_REPO_NAME, reason: "start is not available in this build" });
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, { status: 503, text: JSON.stringify({ error: "no", kind: "unavailable", receipt: unavailable }) }), { kind: "answered", receipt: unavailable });
});

test("no answer, a timeout, or a reply with no receipt after the daemon may have acted is an unknown outcome; a refusal is not changed", () => {
  // The request may have reached the daemon and been recorded: never "not changed".
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, null), { kind: "failed", line: uncertainLine(FAKE_REPO_NAME, NO_ANSWER) });
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, { status: 503, text: JSON.stringify({ error: "busy" }) }), { kind: "failed", line: uncertainLine(FAKE_REPO_NAME, noReceipt(503)) });
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, { status: 500, text: "" }), { kind: "failed", line: uncertainLine(FAKE_REPO_NAME, noReceipt(500)) });
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, { status: 200, text: "not json" }), { kind: "failed", line: uncertainLine(FAKE_REPO_NAME, noReceipt(200)) });
  assert.equal(uncertainLine(FAKE_REPO_NAME, NO_ANSWER), "Agent setup for repo: Mission Control did not answer, so the choice may or may not have been recorded. Press the key again to find out; a choice already recorded is not recorded twice.");
  assert.ok(!/not changed/.test(uncertainLine(FAKE_REPO_NAME, NO_ANSWER)));
  // A refusal comes before anything is recorded: nothing changed.
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, { status: 401, text: "{}" }), { kind: "failed", line: failedLine(FAKE_REPO_NAME, TOKEN_REFUSED) });
  assert.equal(failedLine(FAKE_REPO_NAME, TOKEN_REFUSED), "Agent setup for repo was not changed: Mission Control refused this session's token. Press the key again to retry.");
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, { status: 400, text: JSON.stringify({ error: "bad" }) }), { kind: "failed", line: failedLine(FAKE_REPO_NAME, noReceipt(400)) });
});

test("the preview turned off under the row is an answer: it ends the row and says so", () => {
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, { status: 404, text: JSON.stringify({ error: "off", feature: "repo-setup" }) }), { kind: "off", line: REPO_SETUP_OFF_LINE });
  assert.deepEqual(readRepoSetupReply(FAKE_REPO_NAME, { status: 404, text: JSON.stringify({ error: "off", feature: "headless-mode" }) }), { kind: "off", line: REPO_SETUP_OFF_LINE });
  assert.equal(readRepoSetupReply(FAKE_REPO_NAME, { status: 404, text: JSON.stringify({ error: "unknown session" }) }).kind, "failed", "any other 404 is no answer");
});

interface Drawn {
  type: string;
  props: Record<string, unknown>;
}
const record = (type: string) => (props: Record<string, unknown>): Drawn => ({ type, props });
const UI: RepoSetupRowElements = { Box: record("Box"), Text: record("Text"), Button: record("Button") };
function walk(node: unknown): Drawn[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(walk);
  const drawn = node as Drawn;
  return [drawn, ...walk(drawn.props.children)];
}

const childrenOf = (node: Drawn): Drawn[] => node.props.children as Drawn[];
const shape = (node: Drawn) => childrenOf(node).map((child) => [child.type, child.props.key]);

/** The three buttons on one line need their widths and two gaps, plus the row's padding. */
const BUTTONS_FIT = ROW_INDENT + LABELS.reduce((sum, label) => sum + label.length + BUTTON_CHROME, 0) + 2 * ROW_GAP;
/** The first two on one line. */
const TWO_FIT = ROW_INDENT + LABELS.slice(0, 2).reduce((sum, label) => sum + label.length + BUTTON_CHROME, 0) + ROW_GAP;
const B = (choice: string) => ["Button", `repo-setup:${choice}`];
const BRK = (index: number) => ["Box", `repo-setup:break:${index}`];

test("the buttons pack as a wrapping flex row packs them: one line where all three fit, a new line where the next does not", () => {
  const lines = (columns: number) => repoSetupRowModel(block, columns).buttonLines.map((line) => line.map((b) => b.choice));
  assert.deepEqual(lines(BOUNDARY), [["start", "later", "never"]]);
  assert.deepEqual(lines(BUTTONS_FIT), [["start", "later", "never"]], "the nearest width where all three fit on one line");
  assert.deepEqual(lines(BUTTONS_FIT - 1), [["start", "later"], ["never"]], "one column narrower, Never wraps");
  assert.deepEqual(lines(TWO_FIT), [["start", "later"], ["never"]]);
  assert.deepEqual(lines(TWO_FIT - 1), [["start"], ["later"], ["never"]]);
});

test("at every width the row is one wrapping flex row, its line whole and every label full", () => {
  for (const columns of [BOUNDARY + 20, BOUNDARY, BOUNDARY - 1, 100, BUTTONS_FIT, BUTTONS_FIT - 1, TWO_FIT, TWO_FIT - 1, 30]) {
    const tree = drawRepoSetupRow(UI, repoSetupRowModel(block, columns), () => undefined) as Drawn;
    assert.deepEqual([tree.type, tree.props.key, tree.props.flexDirection, tree.props.flexWrap], ["Box", "repo-setup", "row", "wrap"], `${columns}`);
    const line = childrenOf(tree)[0]!;
    assert.deepEqual([line.type, line.props.children, line.props.wrap], ["Text", block.line, "wrap"], `${columns}`);
    assert.deepEqual(walk(tree).filter((el) => el.type === "Button").map((b) => b.props.label), LABELS, `${columns}`);
    for (const brk of childrenOf(tree).filter((child) => child.type === "Box")) {
      assert.deepEqual([brk.props.width, brk.props.height], ["100%", 0], "a break is full-width and adds no blank line");
    }
  }
});

test("the drawing at the boundary: the whole line then the three buttons beside it, with no break", () => {
  const tree = drawRepoSetupRow(UI, repoSetupRowModel(block, BOUNDARY), () => undefined) as Drawn;
  assert.deepEqual(shape(tree), [["Text", "repo-setup:line"], B("start"), B("later"), B("never")]);
  assert.equal(tree.props.columnGap, ROW_GAP);
});

test("the drawing one column narrower: a break after the line, so all three buttons wrap under it together", () => {
  assert.deepEqual(shape(drawRepoSetupRow(UI, repoSetupRowModel(block, BOUNDARY - 1), () => undefined) as Drawn), [["Text", "repo-setup:line"], BRK(0), B("start"), B("later"), B("never")]);
  assert.deepEqual(shape(drawRepoSetupRow(UI, repoSetupRowModel(block, BUTTONS_FIT), () => undefined) as Drawn), [["Text", "repo-setup:line"], BRK(0), B("start"), B("later"), B("never")]);
});

test("the drawing narrower than the three buttons: the buttons themselves wrap, full labels, where the next no longer fits", () => {
  assert.deepEqual(shape(drawRepoSetupRow(UI, repoSetupRowModel(block, BUTTONS_FIT - 1), () => undefined) as Drawn), [["Text", "repo-setup:line"], BRK(0), B("start"), B("later"), BRK(1), B("never")]);
  assert.deepEqual(shape(drawRepoSetupRow(UI, repoSetupRowModel(block, TWO_FIT - 1), () => undefined) as Drawn), [["Text", "repo-setup:line"], BRK(0), B("start"), BRK(1), B("later"), BRK(2), B("never")]);
});

test("the drawing: the line in the warning role, and three buttons on their keys, each handing back its choice", () => {
  const chosen: string[] = [];
  const tree = drawRepoSetupRow(UI, repoSetupRowModel(block, 100), (choice) => chosen.push(choice)) as Drawn;
  const line = walk(tree).find((el) => el.props.key === "repo-setup:line")!;
  assert.deepEqual([line.type, line.props.color, line.props.children], ["Text", "warning", block.line]);
  const buttons = walk(tree).filter((el) => el.type === "Button");
  assert.deepEqual(buttons.map((b) => [b.props.key, b.props.hotkey, b.props.label]), [
    ["repo-setup:start", "s", "s Start agent setup"],
    ["repo-setup:later", "h", "h Not now (7 days)"],
    ["repo-setup:never", "n", "n Never for this repository"],
  ]);
  // Theme roles only, and none on the buttons: the words carry the meaning with NO_COLOR.
  assert.ok(buttons.every((b) => b.props.color === undefined && b.props.variant === undefined));
  for (const b of buttons) (b.props.onPress as () => void)();
  assert.deepEqual(chosen, ["start", "later", "never"]);
});
