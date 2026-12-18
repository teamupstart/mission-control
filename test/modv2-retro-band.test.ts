import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchRetroBand, HomeDispatchRetroBandRetro, HomeDispatchRetroBandTask } from "../src/shared/home-dispatch-retro-band.ts";
import { answersToSend } from "../src/modv2/hooks/inbox-form.ts";
import { HINT_CLOSE_AT_PROMPT, HINT_CLOSE_FOCUSED, drawRetroBand, focusKeyFor, type RetroBandActions, type RetroBandElements } from "../src/modv2/hooks/retro-band-draw.ts";
import {
  ANY_TAB,
  CLOSED_CHOICE,
  EDITOR_FOOTER,
  EMPTY_BAND,
  anyTasks,
  decide,
  editorFile,
  editorOffer,
  editorText,
  formAnswersOf,
  heldFor,
  isTerminalRefusal,
  keyChange,
  memoriesOf,
  parseRetroCommand,
  resolveEditor,
  rewrite,
  selectedId,
  splitSection,
  startLine,
  tabIds,
  tabsOf,
  type RetroBandChoice,
  type StartNote,
} from "../src/modv2/hooks/retro-band-model.ts";
import { crumbOf, drawRetroReader, type RetroReaderActions, type RetroReaderElements } from "../src/modv2/hooks/retro-reader-draw.ts";

interface Drawn {
  type: string;
  props: Record<string, unknown>;
}
const record = (type: string) => (props: Record<string, unknown>): Drawn => ({ type, props });
const UI: RetroBandElements & RetroReaderElements = {
  Box: record("Box"), Text: record("Text"), Button: record("Button"), Input: record("Input"), Markdown: record("Markdown"), Link: record("Link"),
};

function walk(node: unknown): Drawn[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(walk);
  const drawn = node as Drawn;
  return [drawn, ...walk(drawn.props.children)];
}
/** Every string a person reads, in order. */
const words = (node: unknown): string => walk(node).flatMap((el) => (typeof el.props.children === "string" ? [el.props.children] : [])).join("");
const buttons = (node: unknown): Drawn[] => walk(node).filter((el) => el.type === "Button");
const labels = (node: unknown): string[] => buttons(node).map((b) => String(b.props.label));

const BODY = [
  "# Retro memories",
  "",
  "## memory-one: the first memory",
  "Run `npm run voice:fixtures` first.",
  "",
  "Evidence: turn 28, you said it was the cold fixture.",
  "",
  "## memory-two: the second memory",
  "A second proposal.",
  "",
  "## memory-three: the third memory",
  "A third proposal.",
].join("\n");

const decision = (id: string) => ({
  id,
  question: `Add ${id}?`,
  options: [{ id: "add", label: "Commit it" }, { id: "skip", label: "Skip it" }],
  allowsText: true,
});
const FORM = { revisionHash: "h1", body: BODY, decisions: [decision("memory-one"), decision("memory-two"), decision("memory-three")] };

const retro = (id: string, patch: Partial<HomeDispatchRetroBandRetro> = {}): HomeDispatchRetroBandRetro => ({
  id, title: `Task ${id}`, worker: "Nova", repoRoot: "/work/mc", repoName: "mc", inThisRepo: true, stage: "started", stageAt: 1_000,
  because: [], startsAs: null, review: null, done: null, ...patch,
});
const review = (id: string): HomeDispatchRetroBandRetro => retro(id, { stage: "review", review: { taskId: `retro-${id}`, reviewId: `rv-${id}`, form: FORM } });
const task = (id: string, patch: Partial<HomeDispatchRetroBandTask> = {}): HomeDispatchRetroBandTask => ({
  taskId: id, title: `Finished ${id}`, worker: "Kite", repoRoot: "/work/mc", repoName: "mc", inThisRepo: true, changedAt: 1, unavailable: null, ...patch,
});
const band = (retros: HomeDispatchRetroBandRetro[], history: HomeDispatchRetroBandRetro[] = [], others: HomeDispatchRetroBandTask[] = []): HomeDispatchRetroBand => ({ retros, history, others });
const open = (patch: Partial<RetroBandChoice> = {}): RetroBandChoice => ({ ...CLOSED_CHOICE, isOpen: true, ...patch });
const NO_NOTES: Record<string, StartNote> = {};

test("tabs run by urgency: review, committing, drafting and started, then offered, this repository first, then history and Any task", () => {
  const b = band(
    [
      retro("offer", { stage: "offered" }),
      retro("draft-far", { stage: "drafting", inThisRepo: false, stageAt: 9 }),
      retro("commit", { stage: "committing" }),
      retro("draft-here", { stage: "drafting", stageAt: 1 }),
      review("review"),
      retro("start-here", { stage: "started", stageAt: 5 }),
    ],
    [retro("old-1", { stage: "done" }), retro("old-2", { stage: "done" })],
  );
  assert.deepEqual(tabIds(b), ["review", "commit", "start-here", "draft-here", "draft-far", "offer", "old-1", "old-2", ANY_TAB]);
  assert.deepEqual(tabsOf(b).history.map((r) => r.id), ["old-1", "old-2"]);
});

test("a selection that is gone falls back to the first tab, and an empty band has only Any task", () => {
  assert.equal(selectedId(open({ selected: "gone" }), band([retro("a")])), "a");
  assert.deepEqual(tabIds(EMPTY_BAND), [ANY_TAB]);
});

test("a key the band has no use for is null, so the prompt keeps it", () => {
  const b = band([retro("a"), retro("b")]);
  assert.equal(keyChange(CLOSED_CHOICE, b, NO_NOTES, "left"), null, "a closed band takes nothing");
  assert.equal(keyChange(open({ selected: "a" }), b, NO_NOTES, "left"), null, "first tab: nothing to the left");
  assert.equal(keyChange(open({ selected: "a" }), b, NO_NOTES, "up"), null, "a retro under way has no list");
  assert.equal(keyChange(open({ selected: "a" }), b, NO_NOTES, "return"), null, "nothing to start or read");
  assert.equal(keyChange(open({ selected: "a" }), b, NO_NOTES, "right")?.choice.selected, "b");
  assert.equal(keyChange(open({ selected: ANY_TAB }), b, NO_NOTES, "right"), null, "Any task is the last tab");
});

test("an offered retro starts on Enter, unless its text sits unsent in a prompt box", () => {
  const b = band([retro("a", { stage: "offered" })]);
  assert.deepEqual(keyChange(open(), b, NO_NOTES, "return")?.effect, { kind: "start", retroId: "a" });
  const pasted: Record<string, StartNote> = { a: { tone: "error", text: "typed, not submitted", sticky: true } };
  assert.equal(keyChange(open(), b, pasted, "return"), null);
});

test("the review list moves with the arrows, reads with Enter, and submits only once every memory is decided", () => {
  const r = review("a");
  const b = band([r]);
  let choice = open();
  assert.deepEqual(keyChange(choice, b, NO_NOTES, "return")?.effect, { kind: "read", retroId: "a", memoryId: "memory-one" });
  assert.equal(keyChange(choice, b, NO_NOTES, "up"), null, "the cursor stops at the first memory");
  choice = keyChange(choice, b, NO_NOTES, "down")!.choice;
  choice = keyChange(choice, b, NO_NOTES, "down")!.choice;
  choice = keyChange(choice, b, NO_NOTES, "down")!.choice;
  assert.equal(choice.memoryAt.a, 3, "Submit is after the three memories");
  assert.equal(keyChange(choice, b, NO_NOTES, "return"), null, "Submit does nothing while memories are undecided");
  choice = keyChange(choice, b, NO_NOTES, "down")!.choice;
  assert.deepEqual(keyChange(choice, b, NO_NOTES, "return")?.effect, { kind: "dismiss", retroId: "a" });
  assert.equal(keyChange(choice, b, NO_NOTES, "down"), null, "Dismiss is the last row");
  for (const [id, how] of [["memory-one", "commit"], ["memory-two", "skip"], ["memory-three", "commit"]] as const) choice = decide(choice, r, id, how);
  choice = { ...choice, memoryAt: { a: 3 } };
  assert.deepEqual(keyChange(choice, b, NO_NOTES, "return")?.effect, { kind: "submit", retroId: "a" });
});

test("a decision selects the next undecided memory, and Submit when none is left", () => {
  const r = review("a");
  let choice = decide(open(), r, "memory-one", "commit");
  assert.equal(choice.memoryAt.a, 1);
  choice = rewrite(choice, r, "memory-three", "  My own words.  ", "here");
  assert.equal(choice.memoryAt.a, 1, "memory two is still undecided");
  choice = decide(choice, r, "memory-two", "skip");
  assert.equal(choice.memoryAt.a, 3);
  const held = memoriesOf(FORM, heldFor(choice, r));
  assert.deepEqual(held.map((m) => m.answer?.decision), ["commit", "skip", "rewrite"]);
  assert.equal(held[2]!.answer?.text, "My own words.");
});

test("empty words undo a rewrite, and a revised review drops what was held for the old one", () => {
  const r = review("a");
  let choice = rewrite(open(), r, "memory-one", "words", "here");
  assert.equal(memoriesOf(FORM, heldFor(choice, r))[0]!.answer?.decision, "rewrite");
  choice = rewrite(choice, r, "memory-one", "   ", "here");
  assert.equal(memoriesOf(FORM, heldFor(choice, r))[0]!.answer, null);
  choice = decide(choice, r, "memory-one", "commit");
  const revised = { ...r, review: { ...r.review!, form: { ...FORM, revisionHash: "h2" } } };
  assert.equal(heldFor(choice, revised), undefined);
});

test("held decisions go out in the pane form's shape: add, skip, or the person's words", () => {
  const r = review("a");
  let choice = decide(open(), r, "memory-one", "commit");
  choice = decide(choice, r, "memory-two", "skip");
  choice = rewrite(choice, r, "memory-three", "Rewritten.", "nvim");
  const memories = memoriesOf(FORM, heldFor(choice, r));
  assert.deepEqual(answersToSend(FORM, formAnswersOf(memories)), [
    { decisionId: "memory-one", option: "add" },
    { decisionId: "memory-two", option: "skip" },
    { decisionId: "memory-three", text: "Rewritten." },
  ]);
});

test("a memory is titled and split from the review's own text, with the review's option labels", () => {
  const [one] = memoriesOf(FORM, undefined);
  assert.equal(one!.title, "the first memory");
  assert.equal(one!.text, "Run `npm run voice:fixtures` first.");
  assert.equal(one!.evidence, "turn 28, you said it was the cold fixture.");
  assert.equal(one!.file, ".agents/memory/memory-one.md");
  assert.deepEqual(one!.labels, { commit: "Commit it", skip: "Skip it" });
  assert.deepEqual(splitSection("## heading\nOnly a proposal."), { text: "Only a proposal.", evidence: null });
});

test("escape sequences in a review never reach a drawing", () => {
  const dirty = { ...FORM, body: "## memory-one: bad\u001b]0;owned\u0007 title\nText\u001b[31m red", decisions: [decision("memory-one")] };
  const [m] = memoriesOf(dirty, undefined);
  assert.equal(`${m!.title}${m!.text}`.includes("\u001b"), false);
});

test("Any task lists every finished task not already a tab, filtered, with its reason when it cannot be picked", () => {
  const b = band([retro("shown")], [], [task("shown"), task("a"), task("b", { title: "Release check", unavailable: "it has no worker session to run a retro from" })]);
  assert.deepEqual(anyTasks(b, "").map((t) => t.taskId), ["a", "b"]);
  assert.deepEqual(anyTasks(b, "  RELEASE ").map((t) => t.taskId), ["b"]);
  const choice = open({ selected: ANY_TAB });
  assert.deepEqual(keyChange(choice, b, NO_NOTES, "return")?.effect, { kind: "startAny", taskId: "a" });
  const second = keyChange(choice, b, NO_NOTES, "down")!.choice;
  assert.equal(keyChange(second, b, NO_NOTES, "return"), null, "a task that cannot be picked starts nothing");
  const drawn = drawRetroBand(UI, { columns: 100, isFocused: false, reading: null, now: 0 }, { band: b, choice: second, notes: NO_NOTES, problem: null, loaded: true }, noActions());
  assert.match(words(drawn), /cannot be picked: it has no worker session/);
  assert.equal(walk(drawn).some((el) => el.type === "Input"), true, "the filter is an Input");
});

// ---- the drawings ----

function noActions(calls: string[] = []): RetroBandActions {
  return {
    pickTab: (id) => void calls.push(`tab:${id}`),
    read: (r, m) => void calls.push(`read:${r}:${m}`),
    submit: (r) => void calls.push(`submit:${r}`),
    dismiss: (r) => void calls.push(`dismiss:${r}`),
    start: (r) => void calls.push(`start:${r}`),
    filter: (t) => void calls.push(`filter:${t}`),
    startAny: (t) => void calls.push(`any:${t}`),
    clearNote: (id) => void calls.push(`clear:${id}`),
  };
}
const draw = (b: HomeDispatchRetroBand, choice: RetroBandChoice, extra: { notes?: Record<string, StartNote>; reading?: string | null; isFocused?: boolean; problem?: string | null; calls?: string[] } = {}) =>
  drawRetroBand(UI, { columns: 120, isFocused: extra.isFocused ?? false, reading: extra.reading ?? null, now: 66_000 }, { band: b, choice, notes: extra.notes ?? NO_NOTES, problem: extra.problem ?? null, loaded: true }, noActions(extra.calls));

test("the tab strip marks each stage with a glyph, puts finished retros after a history divider, and ends with Any task", () => {
  const text = words(draw(band([review("a"), retro("b", { stage: "offered" })], [retro("c", { stage: "done" })]), open({ selected: "a" })));
  assert.match(text, /│ history/);
  assert.match(text, /\+ Any task/);
  assert.ok(text.indexOf("Task a") < text.indexOf("Task b") && text.indexOf("Task b") < text.indexOf("│ history") && text.indexOf("│ history") < text.indexOf("Task c"));
});

test("the track names every step and times the one in progress", () => {
  const text = words(draw(band([retro("a", { stage: "drafting", stageAt: 1_000 })]), open()));
  for (const step of ["Started", "Drafting", "Needs your review", "Committing", "Done"]) assert.ok(text.includes(step), step);
  assert.match(text, /Drafting 1m 05s/);
  assert.match(text, /━━━/);
  assert.match(text, /───/);
});

test("an offer says why, says whether the worker is live, and starts on a press", () => {
  const calls: string[] = [];
  const live = draw(band([retro("a", { stage: "offered", because: ["you steered it", "it resolved Inspector findings"], startsAs: "typed" })]), open(), { calls });
  assert.match(words(live), /you steered it · it resolved Inspector findings/);
  assert.match(words(live), /Nova is live, so the retro is typed into its session/);
  (buttons(live).find((b) => b.props.label === "Start retro")!.props.onPress as () => void)();
  assert.deepEqual(calls, ["start:a"]);
  const unreachable = draw(band([retro("a", { stage: "offered", startsAs: "session" })]), open());
  assert.match(words(unreachable), /Nova cannot be typed into, so starting opens a new retro session right away/);
  assert.equal(/has exited/.test(words(unreachable)), false, "a worker that cannot be typed into is not always one that exited");
});

test("a merged pull request, and a retro already filed in the backlog, are worded as what they are", () => {
  const merged = words(draw(band([retro("a", { stage: "offered", startsAs: "followUp" })]), open()));
  assert.match(merged, /Nova's pull request merged, so starting runs the retro as a follow-up task of its own/);
  assert.equal(/has exited/.test(merged), false);
  const parked = draw(band([retro("a", { stage: "offered", startsAs: "backlog", because: ["its retro is filed in the backlog and has not started"] })]), open());
  assert.match(words(parked), /The retro is filed in the backlog and has not started\. Starting runs it now\./);
  assert.equal(/Drafting \d|Started \d/.test(words(parked)), false, "nothing is running, so no clock");
  assert.ok(labels(parked).includes("Start retro"));
});

test("a retro whose text sits unsent in a prompt box shows it and offers no Start", () => {
  const notes = { a: { tone: "error" as const, text: "The retro text reached the worker's prompt box but was not submitted.", sticky: true } };
  const drawn = draw(band([retro("a", { stage: "offered", startsAs: "typed" })]), open(), { notes });
  assert.match(words(drawn), /reached the worker's prompt box/);
  assert.deepEqual(labels(drawn).filter((l) => l === "Start retro" || l === "I've submitted it"), ["I've submitted it"]);
});

test("a settled note under a retro is one plain button that closes it", () => {
  const calls: string[] = [];
  const drawn = draw(band([retro("a", { stage: "started" })]), open(), { notes: { a: { tone: "ok", text: "A retro session started at once.", sticky: false } }, calls });
  const note = buttons(drawn).find((b) => b.props.label === "Dismiss")!;
  assert.match(words(note), /A retro session started at once\./);
  (note.props.onPress as () => void)();
  assert.deepEqual(calls, ["clear:a"]);
});

test("the review list shows the meter, a pill per decision, the peek under the cursor and Submit dim until all are decided", () => {
  const r = review("a");
  const b = band([r]);
  let choice = decide(open(), r, "memory-one", "commit");
  const partial = draw(b, choice);
  const text = words(partial);
  assert.match(text, /1 of 3 decided/);
  assert.match(text, /▰▱▱|▰/);
  assert.match(text, / Commit /);
  assert.match(text, /Submit {2}· {2}2 left to decide/);
  assert.match(text, /Dismiss review {2}· {2}writes nothing/);
  assert.match(text, /A second proposal\. {3}⏎ read/, "the selected row has a one-line peek");
  assert.ok(labels(partial).includes("Submit answers"));
  choice = rewrite(decide(choice, r, "memory-two", "skip"), r, "memory-three", "mine", "here");
  const ready = words(draw(b, choice));
  assert.match(ready, /Submit 3 answers/);
  assert.match(ready, /3 of 3 decided/);
  assert.match(ready, / Skip /);
  assert.match(ready, / Rewrite /);
  assert.match(ready, /ready to submit/);
});

test("the row being read is marked, and has no peek", () => {
  const drawn = draw(band([review("a")]), open(), { reading: "a:memory-one" });
  assert.match(words(drawn), /▸ reading/);
  assert.equal(/first\. {3}⏎ read/.test(words(drawn)), false);
});

test("a press on Submit before every memory is decided sends nothing", () => {
  const calls: string[] = [];
  const drawn = draw(band([review("a")]), open(), { calls });
  (buttons(drawn).find((b) => b.props.label === "Submit answers")!.props.onPress as () => void)();
  assert.deepEqual(calls, []);
});

test("the done view lists each memory's final pill and file, then where it landed", () => {
  const done = retro("d", {
    stage: "done",
    done: {
      memories: [
        { id: "m1", title: "Backoff tests advance the fake timer", decision: "commit", file: ".agents/memory/m1.md" },
        { id: "m2", title: "Retry ids are append-only", decision: "rewrite", file: ".agents/memory/m2.md" },
        { id: "m3", title: "Foreman logs are noisy", decision: "skip", file: null },
      ],
      landed: { branch: "feat/backoff", pullRequest: { number: 2461, url: "https://github.com/x/y/pull/2461" }, followUp: true },
      nothing: null,
    },
  });
  const drawn = draw(band([], [done]), open());
  const text = words(drawn);
  assert.match(text, / Committed /);
  assert.match(text, / Rewritten /);
  assert.match(text, / Skipped /);
  assert.match(text, /\.agents\/memory\/m1\.md/);
  assert.match(text, /Follow-up PR · feat\/backoff/);
  assert.equal(walk(drawn).some((el) => el.type === "Link" && el.props.href === "https://github.com/x/y/pull/2461"), true);
  const nothing = words(draw(band([], [retro("e", { stage: "done", done: { memories: [], landed: null, nothing: "you skipped every memory, so nothing was written" } })]), open()));
  assert.match(nothing, /No memory changes {2}· {2}you skipped every memory/);
  const unconfirmed = words(draw(band([], [retro("e", { stage: "done", done: { memories: [{ id: "m1", title: "Warm it", decision: "commit", file: null }], landed: null, nothing: "the retro ended before the memories were recorded as written" } })]), open()));
  assert.match(unconfirmed, /Not confirmed as written {2}· {2}the retro ended before/);
  assert.match(unconfirmed, / Not confirmed /, "the pill does not claim Committed");
  assert.doesNotMatch(unconfirmed, / Committed /);
  assert.doesNotMatch(unconfirmed, /No memory changes/, "a Committed pill never sits above No memory changes");
});

test("the hint names the keys for the stage, and how to close from the prompt or the band", () => {
  assert.match(words(draw(band([review("a")]), open())), new RegExp(HINT_CLOSE_AT_PROMPT.replace(/[/]/g, "\\/")));
  assert.match(words(draw(band([review("a")]), open(), { isFocused: true })), new RegExp(HINT_CLOSE_FOCUSED));
  assert.match(words(draw(band([retro("a", { stage: "offered" })]), open())), /⏎ start retro/);
});

test("a failed poll says so under what is drawn, and loading says loading", () => {
  assert.match(words(draw(band([retro("a")]), open(), { problem: "Mission Control is not answering." })), /Mission Control is not answering\. What is drawn may be out of date\./);
  const loading = drawRetroBand(UI, { columns: 100, isFocused: false, reading: null, now: 0 }, { band: EMPTY_BAND, choice: open(), notes: NO_NOTES, problem: null, loaded: false }, noActions());
  assert.match(words(loading), /Loading retros…/);
});

test("the focus ring follows the list cursor, so Enter presses the row the cursor is on", () => {
  const r = review("a");
  const b = band([r]);
  assert.equal(focusKeyFor(open(), b), "retro-band:memory:a:0");
  assert.equal(focusKeyFor(open({ memoryAt: { a: 3 } }), b), "retro-band:submit");
  assert.equal(focusKeyFor(open({ memoryAt: { a: 4 } }), b), "retro-band:dismiss");
  assert.equal(focusKeyFor(open(), band([retro("o", { stage: "offered" })])), "retro-band:start:o");
});

// ---- the reader ----

const readerActions = (calls: string[] = []): RetroReaderActions => ({
  commit: () => void calls.push("commit"), skip: () => void calls.push("skip"), edit: () => void calls.push("edit"),
  stopEditing: () => void calls.push("stop"), rewrite: (w) => void calls.push(`rewrite:${w}`), openEditor: () => void calls.push("editor"),
});
const subject = () => ({ task: "Auth token refresh", index: 0, count: 3, memory: memoriesOf(FORM, undefined)[0]! });

test("the reader renders the proposal as Markdown, then EVIDENCE and WRITES, with Commit as the primary default", () => {
  const drawn = drawRetroReader(UI, { rows: 40, editing: false, editor: null, note: null }, subject(), readerActions());
  const text = words(drawn);
  assert.equal(crumbOf(subject()), "Auth token refresh · Memory 1 of 3");
  assert.match(text, /Auth token refresh · Memory 1 of 3/);
  assert.match(text, /undecided/);
  assert.match(text, /EVIDENCE/);
  assert.match(text, /WRITES/);
  assert.match(text, /\.agents\/memory\/memory-one\.md/);
  const markdown = walk(drawn).filter((el) => el.type === "Markdown").map((el) => String(el.props.text));
  assert.ok(markdown[0]!.includes("Run `npm run voice:fixtures` first."));
  const commit = buttons(drawn).find((b) => b.props.label === "Commit it")!;
  assert.equal(commit.props.variant, "primary");
  assert.equal(commit.props.autoFocus, true);
  assert.deepEqual(labels(drawn), ["Commit it", "Skip it", "Edit here"], "no editor button where the terminal cannot be lent");
});

test("the reader offers Open in the editor only where one can take the terminal, and says why not otherwise", () => {
  const withEditor = drawRetroReader(UI, { rows: 40, editing: false, editor: "nvim", note: null }, subject(), readerActions());
  assert.deepEqual(labels(withEditor), ["Commit it", "Skip it", "Edit here", "Open in nvim"]);
  assert.match(words(withEditor), /o open in nvim/);
  const without = drawRetroReader(UI, { rows: 40, editing: false, editor: null, note: "No editor found." }, subject(), readerActions());
  assert.match(words(without), /No editor found\./);
  assert.equal(labels(without).some((l) => l.startsWith("Open in")), false);
});

test("Edit here shows a tall prefilled field, whose Enter uses the words, with Cancel", () => {
  const calls: string[] = [];
  const drawn = drawRetroReader(UI, { rows: 40, editing: true, editor: null, note: null }, subject(), readerActions(calls));
  const input = walk(drawn).find((el) => el.type === "Input")!;
  assert.equal(input.props.value, "Run `npm run voice:fixtures` first.");
  assert.ok((input.props.rows as number) >= 6);
  (input.props.onSubmit as (w: string) => void)("new words");
  (buttons(drawn).find((b) => b.props.label === "Cancel")!.props.onPress as () => void)();
  assert.deepEqual(calls, ["rewrite:new words", "stop"]);
});

test("the reader shows the pill, and says whose words replace the proposal", () => {
  const r = review("a");
  const choice = rewrite(open(), r, "memory-one", "Mine.", "nvim");
  const memory = memoriesOf(FORM, heldFor(choice, r))[0]!;
  const text = words(drawRetroReader(UI, { rows: 40, editing: false, editor: null, note: null }, { ...subject(), memory }, readerActions()));
  assert.match(text, / Rewrite /);
  assert.match(text, /Your words, from nvim\. They replace the proposal\./);
});

// ---- the editor ----

test("the editor file round trips: the text above the footer is the rewrite, and the footer is never read back", () => {
  const memory = memoriesOf(FORM, undefined)[0]!;
  const file = editorFile({ task: "Auth token refresh", worker: "Nova" }, memory);
  assert.ok(file.includes(EDITOR_FOOTER));
  assert.ok(file.includes("Writes    .agents/memory/memory-one.md"));
  assert.equal(editorText(file), memory.text);
  const edited = file.replace("Run `npm run voice:fixtures` first.", "Always warm the fixture.");
  assert.equal(editorText(edited), "Always warm the fixture.");
  assert.equal(editorText(`# Title\n\nWords\n${EDITOR_FOOTER}\nEvidence nope\n-->`), "Words");
});

test("the editor is $VISUAL, then $EDITOR, then the first of nvim, vim, vi, nano found on the PATH", async () => {
  const none = async () => false;
  assert.deepEqual(await resolveEditor({ visual: "code -w", editor: "vim", path: "/bin" }, none), { command: ["code", "-w"], via: "$VISUAL", noHandoff: null });
  assert.deepEqual((await resolveEditor({ visual: " ", editor: "emacs -nw", path: "/bin" }, none)).command, ["emacs", "-nw"]);
  const present = new Set(["/usr/bin/vim", "/opt/bin/nano"]);
  const checked: string[] = [];
  const found = await resolveEditor({ visual: undefined, editor: undefined, path: "/opt/bin:/usr/bin/" }, async (p) => (checked.push(p), present.has(p)));
  assert.deepEqual(found.command, ["/usr/bin/vim"], "vim is checked before nano, whichever directory holds it first");
  assert.deepEqual(checked.slice(0, 3), ["/opt/bin/nvim", "/usr/bin/nvim", "/opt/bin/vim"]);
  const missing = await resolveEditor({ visual: undefined, editor: undefined, path: "/bin" }, none);
  assert.equal(missing.command, null);
  assert.match(missing.via, /No editor found/);
});

test("the editor is offered only on the terminal, and a refusal that mentions the terminal stops offering it", () => {
  const status = { command: ["/usr/bin/nvim"], via: "found on PATH", noHandoff: null };
  assert.deepEqual(editorOffer(status, true), { editor: "nvim", why: null });
  assert.equal(editorOffer(status, false).editor, null);
  assert.match(editorOffer({ ...status, noHandoff: "nvim cannot take over this session's terminal." }, true).why ?? "", /cannot take over/);
  assert.match(editorOffer({ command: null, via: "No editor found.", noHandoff: null }, true).why ?? "", /No editor found/);
  assert.equal(isTerminalRefusal("this session has no Terminal to lend"), true);
  assert.equal(isTerminalRefusal("permission denied"), false);
});

// ---- words ----

test("the command takes no argument or `history N` up to the daemon's most", () => {
  assert.deepEqual(parseRetroCommand(""), { kind: "toggle" });
  assert.deepEqual(parseRetroCommand("history 5"), { kind: "history", count: 5 });
  assert.deepEqual(parseRetroCommand("History 0"), { kind: "history", count: 0 });
  assert.deepEqual(parseRetroCommand("history 21"), { kind: "invalid" });
  assert.deepEqual(parseRetroCommand("history"), { kind: "invalid" });
  assert.deepEqual(parseRetroCommand("later"), { kind: "invalid" });
});

test("a started retro is worded by what the daemon did", () => {
  const base = { ok: true, taskId: "t", message: "m" } as const;
  assert.equal(startLine("Auth", { ...base, outcome: "sent" }), "The retro was typed into Auth's session.");
  assert.equal(startLine("Auth", { ...base, outcome: "started", task: { id: "x", title: "Retro: Auth" } }), "A retro session started at once: Retro: Auth.");
  assert.equal(startLine("Auth", { ...base, outcome: "filed" }), "The retro was filed as a task.");
  assert.equal(startLine("Auth", { ...base, message: "plain \u001b[31mwords" }), "plain words");
});

test("the poll's problem and a pull request link from the daemon are drawn without terminal escapes", () => {
  const ESC = String.fromCharCode(27);
  const down = words(draw(band([retro("a")]), open(), { problem: `bad ${ESC}[31mred${ESC}[0m answer` }));
  assert.equal(down.includes(ESC), false);
  assert.match(down, /bad .*red.* answer/);
  const finished = retro("d", { stage: "done", done: { memories: [], landed: { branch: null, pullRequest: { number: 7, url: `https://github.example/o/r/pull/7${ESC}[2J` }, followUp: true }, nothing: null } });
  const link = walk(draw(band([], [finished]), open({ selected: "d" }))).find((el) => el.type === "Link");
  assert.ok(link, "the pull request is a link");
  assert.equal(String(link.props.href).includes(ESC), false);
});

// ---- the pasted guard reaches `+ Any task` -------------------------------------------------

const PASTED: Record<string, StartNote> = { t1: { tone: "error", text: "The retro text reached the worker's prompt box but was not submitted.", sticky: true } };

test("a task whose retro text sits unsent in its prompt box cannot be started again from + Any task, by key or by row", () => {
  const b = band([], [], [task("t1"), task("t2")]);
  assert.deepEqual(keyChange(open({ selected: ANY_TAB }), b, NO_NOTES, "return")?.effect, { kind: "startAny", taskId: "t1" });
  assert.equal(keyChange(open({ selected: ANY_TAB }), b, PASTED, "return"), null, "Enter does nothing on the pasted row");
  assert.deepEqual(keyChange(open({ selected: ANY_TAB, anyAt: 1 }), b, PASTED, "return")?.effect, { kind: "startAny", taskId: "t2" }, "another row still starts");
});

test("the pasted any-task row says why it cannot be picked, shows the text with I've submitted it, and offers no start", () => {
  const calls: string[] = [];
  const drawn = draw(band([], [], [task("t1"), task("t2")]), open({ selected: ANY_TAB }), { notes: PASTED, calls });
  const text = words(drawn);
  assert.match(text, /cannot be picked: its retro text sits unsent in its prompt box/);
  assert.match(text, /reached the worker's prompt box/);
  assert.ok(labels(drawn).includes("I've submitted it"));
  assert.equal(labels(drawn).filter((l) => l === "Dismiss").length, 0, "the sticky note is not a plain Dismiss note");
  (buttons(drawn).find((b) => b.props.label === "Start a retro for Finished t1")!.props.onPress as () => void)();
  assert.deepEqual(calls, [], "pressing the row starts nothing");
  (buttons(drawn).find((b) => b.props.label === "I've submitted it")!.props.onPress as () => void)();
  assert.deepEqual(calls, ["clear:t1"]);
});

test("the ring goes to I've submitted it on a pasted retro, offered or any-task, and to Start otherwise", () => {
  assert.equal(focusKeyFor(open({ selected: ANY_TAB }), band([], [], [task("t1")]), PASTED), "retro-band:submitted:t1");
  assert.equal(focusKeyFor(open({ selected: ANY_TAB }), band([], [], [task("t1")])), "retro-band:any:t1");
  const offered = band([retro("o", { stage: "offered" })]);
  assert.equal(focusKeyFor(open(), offered, { o: { tone: "error", text: "x", sticky: true } }), "retro-band:submitted:o");
  assert.equal(focusKeyFor(open(), offered), "retro-band:start:o");
});

// ---- the keys the band borrows ----------------------------------------------------------

test("the prompt lends only plain arrows and Enter, and only while it is empty", async () => {
  const { promptLends, ringKeyAction } = await import("../src/modv2/hooks/retro-band-model.ts");
  for (const key of ["left", "right", "up", "down", "return"]) assert.equal(promptLends({ key }, ""), key);
  for (const key of ["left", "down", "return"]) assert.equal(promptLends({ key }, "half a sentence"), null, "text in the prompt keeps its keys");
  for (const key of ["a", "r", "escape", "tab", "backspace"]) assert.equal(promptLends({ key }, ""), null, `${key} is always the prompt's`);
  assert.equal(promptLends({ key: "down", ctrl: true }, ""), null);
  assert.equal(promptLends({ key: "return", shift: true }, ""), null, "shift+Enter is a newline");
  assert.equal(promptLends({ key: "up", meta: true }, ""), null);

  assert.deepEqual(ringKeyAction("escape"), { kind: "close" });
  assert.deepEqual(ringKeyAction("down"), { kind: "move", key: "down" });
  assert.equal(ringKeyAction("return"), null, "Enter on a focused Button presses it already");
  assert.equal(ringKeyAction("x"), null);
});

test("a lent key does something only when the band is open and has a use for it", () => {
  const b = band([retro("a")]);
  assert.equal(keyChange(CLOSED_CHOICE, b, NO_NOTES, "down"), null, "a closed band takes nothing");
  assert.equal(keyChange(open(), b, NO_NOTES, "return"), null, "Enter on a started retro is the prompt's");
  assert.equal(keyChange(open(), band([review("a")]), NO_NOTES, "down")?.choice.memoryAt.a, 1, "an arrow moves the list cursor");
});
