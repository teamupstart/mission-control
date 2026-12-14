import assert from "node:assert/strict";
import test from "node:test";
import {
  BRIEF_PREVIEW_CHARS,
  DETAILS_LABEL,
  EMPTY_CARD_STATE,
  HIDE_BRIEF,
  NOT_CREATED_YET,
  SHOW_BRIEF,
  cardModel,
  drawCard,
  withCall,
  withProposal,
  withToggled,
  type CardElements,
  type CardState,
  type ProposalRecord,
  type ToolRow,
} from "../src/modv2/hooks/launcher-card.ts";
import { PROPOSAL_PREFIX } from "../src/modv2/hooks/launcher-tool.ts";
import { TASK_KIND_INFO } from "../src/shared/task.ts";
import type { TaskKind } from "../src/shared/types.ts";

const KINDS: TaskKind[] = ["ship", "bugfix", "plan", "scout", "document"];

const row = (over: Partial<ToolRow> & { input: unknown }): ToolRow => ({
  toolUseId: "toolu_1",
  output: undefined,
  isRunning: false,
  isErrored: false,
  isExpanded: false,
  ...over,
});

const firstInput = { brief: "Design a retro experience for the team", title: "Design retro experience", kind: "scout", context: "The app is in src/web. Secret-free notes." };
const record = (over: Partial<ProposalRecord> = {}): ProposalRecord => ({
  kind: "scout",
  title: "Design retro experience",
  intent: "now",
  repo: "mission-control",
  afterWork: "Scout review",
  ...over,
});

/** A state where the first call (toolu_1) proposed `mc-1`. */
const proposedState = (rec: ProposalRecord = record()): CardState => withCall(withProposal(EMPTY_CARD_STATE, "mc-1", rec), "toolu_1", { type: "proposed", code: "mc-1" });
const proposalText = `${PROPOSAL_PREFIX} Tell the person this ...`;

test("a running first call reads Preparing a <kind> task and shows no argument list", () => {
  const model = cardModel(row({ input: firstInput, isRunning: true }), EMPTY_CARD_STATE);
  assert.ok(model);
  assert.equal(model.sentence, "Preparing a scout task: Design retro experience");
  assert.ok(!model.sentence.includes("brief"));
  assert.ok(!(model.detail ?? "").includes("context"));
});

test("a resolved first call says nothing is created yet and shows repository and After work", () => {
  const model = cardModel(row({ input: firstInput, output: proposalText }), proposedState());
  assert.ok(model);
  assert.equal(model.sentence, "Proposed a scout task: Design retro experience. Starts now. Waiting for your go-ahead.");
  assert.ok(model.detail?.includes(NOT_CREATED_YET));
  assert.ok(model.detail?.includes("Repository: mission-control"));
  assert.ok(model.detail?.includes("After work: Scout review"));
  assert.ok(model.detail?.includes(TASK_KIND_INFO.scout.blurb));
});

test("the proposal's resolved kind and title win over the model's input", () => {
  const model = cardModel(row({ input: { ...firstInput, kind: "ship" }, output: proposalText }), proposedState(record({ kind: "bugfix", title: "Fix the retro" })));
  assert.equal(model?.sentence.startsWith("Proposed a bugfix task: Fix the retro."), true);
});

test("a backlog proposal says it will be saved, and never that it started", () => {
  const state = proposedState(record({ intent: "backlog" }));
  const proposed = cardModel(row({ input: { ...firstInput, intent: "backlog" }, output: proposalText }), state);
  assert.ok(proposed?.sentence.includes("Will be saved to the backlog."));
  assert.ok(!proposed?.sentence.includes("Starts now"));

  const confirmState = withCall(state, "toolu_2", { type: "confirmed", code: "mc-1", ok: true, started: false, line: "Saved." });
  const running = cardModel(row({ toolUseId: "toolu_2", input: { confirm: "mc-1" }, isRunning: true }), confirmState);
  const done = cardModel(row({ toolUseId: "toolu_2", input: { confirm: "mc-1" }, output: "Saved." }), confirmState);
  assert.equal(done?.sentence, "Saved to the backlog: Design retro experience");
  for (const model of [proposed, running, done]) assert.ok(!/Started/.test(model?.sentence ?? ""));
});

test("the confirm call names the proposal's kind and title, running and started", () => {
  const state = withCall(proposedState(), "toolu_2", { type: "confirmed", code: "mc-1", ok: true, started: true, line: "Started." });
  const running = cardModel(row({ toolUseId: "toolu_2", input: { confirm: "mc-1" }, isRunning: true }), state);
  const done = cardModel(row({ toolUseId: "toolu_2", input: { confirm: "mc-1" }, output: "Started." }), state);
  assert.equal(running?.sentence, "Starting your scout task...");
  assert.equal(done?.sentence, "Started scout task: Design retro experience");
});

test("a confirm that was refused reads as an error with the reason and the task", () => {
  const state = withCall(proposedState(), "toolu_2", { type: "refused", line: "The person has not replied to the proposal yet. Nothing was created." });
  const model = cardModel(row({ toolUseId: "toolu_2", input: { confirm: "mc-1" }, output: "x" }), state);
  assert.equal(model?.sentence, "Could not start the scout task: The person has not replied to the proposal yet. Nothing was created.");
  assert.equal(model?.detail, "Task: Design retro experience");
});

test("an errored call shows the reason, with the kind and title when known", () => {
  const model = cardModel(row({ input: firstInput, isErrored: true, output: "Daemon is down" }), EMPTY_CARD_STATE);
  assert.equal(model?.sentence, "Could not start the scout task: Daemon is down");
  assert.equal(model?.detail, "Task: Design retro experience");
  const unknown = cardModel(row({ input: { confirm: "mc-9" }, isErrored: true, output: "Gone" }), EMPTY_CARD_STATE);
  assert.equal(unknown?.sentence, "Could not start the task: Gone");
});

test("a refused first call reads as an error, not a proposal", () => {
  const state = withCall(EMPTY_CARD_STATE, "toolu_1", { type: "refused", line: "Mission Control did not answer." });
  const model = cardModel(row({ input: firstInput, output: "Mission Control did not answer." }), state);
  assert.equal(model?.sentence, "Could not start the scout task: Mission Control did not answer.");
});

test("each of the five kinds draws its own label and accent", () => {
  const seen = new Set<string>();
  for (const kind of KINDS) {
    const model = cardModel(row({ input: { brief: "Do the thing", title: "T", kind }, isRunning: true }), EMPTY_CARD_STATE);
    assert.equal(model?.kind, kind);
    assert.equal(model?.sentence, `Preparing a ${TASK_KIND_INFO[kind].label} task: T`);
    assert.equal(model?.accent, TASK_KIND_INFO[kind].accent);
    seen.add(`${model?.sentence}|${model?.accent}`);
  }
  assert.equal(seen.size, KINDS.length);
});

test("ctrl+o (isExpanded) leaves the row for the raw drawing", () => {
  assert.equal(cardModel(row({ input: firstInput, isRunning: true, isExpanded: true }), EMPTY_CARD_STATE), null);
});

test("missing fields or an unexpected shape fall back to the default row and throw nothing", () => {
  const cases: ToolRow[] = [
    row({ input: undefined }),
    row({ input: null }),
    row({ input: "text" }),
    row({ input: [] }),
    row({ input: {} }),
    row({ input: { brief: 42 } }),
    row({ input: { confirm: 7, brief: "" } }),
    row({ toolUseId: "", input: firstInput }),
    // Resolved with no record and an answer that is not a proposal: left alone.
    row({ input: firstInput, output: { weird: true } }),
    row({ input: firstInput, output: "Some other text" }),
    // A confirm for a code nothing recorded.
    row({ input: { confirm: "mc-404" }, isRunning: true }),
    row({ input: { confirm: "mc-404" }, output: "Started." }),
  ];
  for (const c of cases) assert.equal(cardModel(c, EMPTY_CARD_STATE), null);
});

test("a proposal row of a resumed transcript is still recognised by the fixed opening", () => {
  const model = cardModel(row({ input: firstInput, output: [{ type: "text", text: proposalText }] }), EMPTY_CARD_STATE);
  assert.equal(model?.sentence, "Proposed a scout task: Design retro experience. Starts now. Waiting for your go-ahead.");
  assert.ok(model?.detail?.includes(NOT_CREATED_YET));
  assert.ok(!model?.detail?.includes("Repository"));
});

test("the brief preview is cut near 100 characters and the toggle shows the rest", () => {
  const brief = `${"word ".repeat(40)}end`;
  const model = cardModel(row({ input: { ...firstInput, brief }, isRunning: true }), EMPTY_CARD_STATE);
  assert.ok(model);
  assert.ok(model.preview !== null && model.preview.length <= BRIEF_PREVIEW_CHARS);
  assert.ok(model.preview?.endsWith("…"));
  assert.equal(model.full, brief.trim());
  const short = cardModel(row({ input: { brief: "Short brief", title: "T" }, isRunning: true }), EMPTY_CARD_STATE);
  assert.equal(short?.preview, "Short brief");
  assert.equal(short?.full, null);
});

type Node = { type: string; props: Record<string, unknown> };
const els: CardElements = {
  Box: (props) => ({ type: "Box", props }) as never,
  Text: (props) => ({ type: "Text", props }) as never,
  Button: (props) => ({ type: "Button", props }) as never,
};
const flat = (node: unknown): string => {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(flat).join("");
  const n = node as Node;
  return n?.props ? flat(n.props.children) + (typeof n.props.label === "string" ? `[${n.props.label}]` : "") : "";
};

test("the card hides the full brief and the context until the toggle opens them", () => {
  const brief = `${"word ".repeat(40)}end`;
  const model = cardModel(row({ input: { ...firstInput, brief }, isRunning: true }), EMPTY_CARD_STATE)!;
  const closed = flat(drawCard(els, model, false, () => undefined));
  assert.ok(closed.includes(SHOW_BRIEF));
  assert.ok(!closed.includes(DETAILS_LABEL));
  assert.ok(!closed.includes("Secret-free notes"));
  assert.ok(!closed.includes(brief.trim()));

  const open = flat(drawCard(els, model, true, () => undefined));
  assert.ok(open.includes(HIDE_BRIEF));
  assert.ok(open.includes(brief.trim()));
  assert.ok(open.includes(DETAILS_LABEL));
  assert.ok(open.includes("Secret-free notes"));
});

test("the toggle's press runs the callback, and a surface without buttons stays collapsed", () => {
  const model = cardModel(row({ input: { ...firstInput, brief: "x".repeat(300) }, isRunning: true }), EMPTY_CARD_STATE)!;
  let pressed = 0;
  const tree = drawCard(els, model, false, () => (pressed += 1)) as Node;
  const button = (tree.props.children as Node[]).find((n) => n.type === "Button");
  (button!.props.onPress as () => void)();
  assert.equal(pressed, 1);
  const bare = flat(drawCard({ Box: els.Box, Text: els.Text }, model, true, () => undefined));
  assert.ok(!bare.includes(DETAILS_LABEL));
});

test("the preview boundary: exactly 100 characters is whole, 101 is cut, and an empty brief is no card", () => {
  const preview = (brief: string) => cardModel(row({ input: { brief, title: "T" }, isRunning: true }), EMPTY_CARD_STATE);
  const exact = "a".repeat(BRIEF_PREVIEW_CHARS);
  const over = preview(exact + "b");
  assert.equal(preview(exact)?.preview, exact);
  assert.equal(preview(exact)?.full, null, "nothing hidden, so no toggle");
  assert.equal(over?.preview?.length, BRIEF_PREVIEW_CHARS);
  assert.ok(over?.preview?.endsWith("…"));
  assert.equal(over?.full, exact + "b");
  assert.equal(preview(""), null);
  assert.equal(preview("   \n "), null);
});

test("a proposal outside any repository says a repository is needed, not that it starts now", () => {
  const state = proposedState(record({ repo: null }));
  const now = cardModel(row({ input: firstInput, output: proposalText }), state);
  assert.equal(now?.sentence, "Proposed a scout task: Design retro experience. Needs a repository before it can start. Waiting for your go-ahead.");
  assert.ok(now?.detail?.includes("Repository: none chosen, say which one"));
  const backlog = cardModel(row({ input: firstInput, output: proposalText }), proposedState(record({ repo: null, intent: "backlog" })));
  assert.ok(backlog?.sentence.includes("Needs a repository before it can be saved."));
  assert.ok(!/Starts now|Will be saved/.test(backlog?.sentence ?? ""));
});

test("a short brief with line breaks stays expandable, and a plain one line brief does not", () => {
  const list = "Fix these:\n- the retry\n- the poller";
  const model = cardModel(row({ input: { brief: list, title: "T" }, isRunning: true }), EMPTY_CARD_STATE);
  assert.equal(model?.preview, "Fix these: - the retry - the poller");
  assert.equal(model?.full, list, "the preview flattened it, so the original is offered");
  assert.equal(cardModel(row({ input: { brief: "One line.", title: "T" }, isRunning: true }), EMPTY_CARD_STATE)?.full, null);
  assert.equal(cardModel(row({ input: { brief: "  Padded.  ", title: "T" }, isRunning: true }), EMPTY_CARD_STATE)?.full, null);
});

test("a task filed but not started never reads as Started", () => {
  const line = "Saved to the backlog: Design retro experience. It did not start: no worker is free";
  const state = withCall(proposedState(), "toolu_2", { type: "confirmed", code: "mc-1", ok: true, started: false, line });
  const model = cardModel(row({ toolUseId: "toolu_2", input: { confirm: "mc-1" }, output: line }), state);
  assert.equal(model?.sentence, "Saved scout task: Design retro experience. It did not start.");
  assert.ok(model?.detail?.includes("no worker is free"));
  assert.ok(!/Started/.test(model?.sentence ?? ""));
});

test("an interrupted call is left to Claude Code, even with an outcome recorded", () => {
  const state = withCall(proposedState(), "toolu_2", { type: "confirmed", code: "mc-1", ok: true, started: true, line: "Started." });
  assert.equal(cardModel(row({ toolUseId: "toolu_2", input: { confirm: "mc-1" }, output: "Started.", isInterrupted: true }), state), null);
  assert.equal(cardModel(row({ input: firstInput, isRunning: true, isInterrupted: true }), EMPTY_CARD_STATE), null);
});

test("state helpers do not mutate their input, toggle twice to close, and cap what they keep", () => {
  const before = EMPTY_CARD_STATE;
  const opened = withToggled(before, "a");
  assert.deepEqual(before.open, []);
  assert.deepEqual(opened.open, ["a"]);
  assert.deepEqual(withToggled(opened, "a").open, []);
  let state = EMPTY_CARD_STATE;
  for (let i = 0; i < 100; i += 1) state = withProposal(state, `mc-${i}`, record());
  assert.ok(Object.keys(state.proposals).length <= 40);
  assert.ok("mc-99" in state.proposals);
  assert.ok(!("mc-0" in state.proposals));
});
