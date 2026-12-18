import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchWorkflowBandRun, HomeDispatchWorkflowBandView } from "../src/shared/home-dispatch-workflow-band.ts";
import { HINT_AT_PROMPT, HINT_FOCUSED, drawWorkflowBand, type WorkflowBandElements } from "../src/modv2/hooks/workflow-band-draw.ts";
import {
  BAND_COMMAND_USAGE,
  CLOSED_VIEW,
  NO_RUNS,
  buildBand,
  cycleRound,
  parseBandCommand,
  tabWindow,
  type BandRuns,
  type WorkflowBandView,
} from "../src/modv2/hooks/workflow-band-model.ts";

interface Drawn {
  type: string;
  props: Record<string, unknown>;
}
const record = (type: string) => (props: Record<string, unknown>): Drawn => ({ type, props });
const UI: WorkflowBandElements = { Box: record("Box"), Text: record("Text"), Button: record("Button"), Link: record("Link") };

function walk(node: unknown): Drawn[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(walk);
  const drawn = node as Drawn;
  return [drawn, ...walk(drawn.props.children)];
}
/** Every string a person reads, in order. */
const words = (node: unknown): string => walk(node).flatMap((el) => (typeof el.props.children === "string" ? [el.props.children] : [])).join("");

const run = (id: string, patch: Partial<HomeDispatchWorkflowBandRun> = {}): HomeDispatchWorkflowBandRun => ({
  id, status: "running", workflowName: "No-Mistakes Review", sessionName: `session ${id}`, repoRoot: "/work/mission-control",
  inThisRepo: true, round: 2, maxRepairRounds: 15, updatedAt: 1, ...patch,
});
const RUNS: BandRuns = { live: [run("a"), run("b", { status: "blocked" })], history: [] };
const PR = { number: 2465, url: "https://github.com/teamupstart/mission-control/pull/2465" };
const VIEW: HomeDispatchWorkflowBandView = {
  runId: "a",
  rounds: [1, 2],
  round: { number: 2, inspectorOnly: false },
  current: 0,
  pullRequest: PR,
  stages: [
    {
      name: "Stage 1", tone: "failed", opensPullRequest: false,
      members: [{ name: "test", kind: "check", tone: "failed" }],
      rows: [{ key: "n1", tone: "failed", title: "$ npm test", meta: "Failed · exit 1 · 4m12s", note: "Command · test", tail: ["# fail 1"] }],
    },
    {
      name: "Open pull request", tone: "waiting", opensPullRequest: true,
      members: [{ name: "Open pull request", kind: "action", tone: "waiting" }],
      rows: [{ key: "n2", tone: "waiting", title: "Open pull request", meta: "Not started", note: null, tail: [] }],
    },
  ],
};
const open = (patch: Partial<WorkflowBandView> = {}): WorkflowBandView => ({ ...CLOSED_VIEW, isOpen: true, ...patch });
const FRAME = { columns: 100, maxRows: 30, isFocused: false };

test("the band follows the run until the person chooses: the first run, its stage now, its round as the dashboard counts them", () => {
  const band = buildBand(RUNS, VIEW, open())!;
  assert.deepEqual([band.run.id, band.stage, band.pullRequestStage], ["a", 0, 1]);
  assert.deepEqual(band.round, { number: 2, total: 16, current: 2, inspectorOnly: false });
  assert.equal(buildBand(RUNS, VIEW, open({ stageIndex: 1 }))!.stage, 1);
  assert.equal(buildBand(NO_RUNS, VIEW, open()), null, "no run has a tab");
});

test("a view for another run, or for a round other than the one chosen, draws as loading", () => {
  assert.equal(buildBand(RUNS, VIEW, open({ runId: "b" }))!.round, null);
  assert.equal(buildBand(RUNS, VIEW, open({ round: 1 }))!.stages, null);
  assert.equal(buildBand(RUNS, null, open())!.stages, null);
});

test("a round that has resolved every stage opens on its last", () => {
  assert.equal(buildBand(RUNS, { ...VIEW, current: null }, open())!.stage, 1);
});

test("r and R cycle the rounds and wrap at either end", () => {
  assert.equal(cycleRound([1, 2, 3], 3, 1), 1);
  assert.equal(cycleRound([1, 2, 3], 1, -1), 3);
  assert.equal(cycleRound([1, 2, 3], 2, 1), 3);
  assert.equal(cycleRound([], 1, 1), undefined);
});

test("the tab strip is a window around the chosen run that fits the band", () => {
  const names = Array.from({ length: 10 }, (_, i) => `run ${i}`);
  assert.deepEqual(tabWindow(names, 0, 400), { start: 0, end: 10 });
  const narrow = tabWindow(names, 5, 40);
  assert.ok(narrow.start <= 5 && narrow.end > 5 && narrow.end - narrow.start < 10);
});

test("the band reads as the question picker: a rule, a filled chip for the chosen run, Round N of T, the stages numbered with a cursor, and a legend", () => {
  const band = buildBand(RUNS, VIEW, open());
  const tree = drawWorkflowBand(UI, FRAME, { band, runs: RUNS, problem: null, loaded: true }, () => undefined);
  const text = words(tree);
  assert.match(text, /^─{100}/, "an accent rule on top");
  const chip = walk(tree).find((el) => el.props.key === "workflow-band:tab:a")!;
  assert.equal(chip.props.backgroundColor, "suggestion", "the chosen run is a filled chip");
  assert.match(text, /Round 2 of 16/);
  assert.doesNotMatch(text, /now on/, "the round the run is on is not repeated");
  assert.match(text, /❯  1\. Stage 1/);
  assert.match(text, /\$ npm test {2}Failed · exit 1 · 4m12s/);
  assert.match(text, /│ # fail 1/, "a failed command shows its last lines");
  assert.ok(text.includes(HINT_AT_PROMPT));
  for (const meaning of ["✓ passed", "● running", "○ waiting", "– skipped", "✗ failed"]) assert.ok(text.includes(meaning), meaning);
});

test("the pull request's step carries its number as a link, and opened shows the whole address to click", () => {
  const closed = drawWorkflowBand(UI, FRAME, { band: buildBand(RUNS, VIEW, open()), runs: RUNS, problem: null, loaded: true }, () => undefined);
  const links = (tree: unknown) => walk(tree).filter((el) => el.type === "Link").map((el) => [el.props.href, el.props.children]);
  assert.deepEqual(links(closed), [[PR.url, "#2465"]]);
  const opened = drawWorkflowBand(UI, { ...FRAME, isFocused: true }, { band: buildBand(RUNS, VIEW, open({ stageIndex: 1 })), runs: RUNS, problem: null, loaded: true }, () => undefined);
  assert.deepEqual(links(opened), [[PR.url, "#2465"], [PR.url, PR.url]]);
  assert.ok(words(opened).includes(HINT_FOCUSED));
  assert.match(words(opened), /PR #2465/);
});

test("pressing a stage row chooses that stage", () => {
  const picked: number[] = [];
  const tree = drawWorkflowBand(UI, FRAME, { band: buildBand(RUNS, VIEW, open()), runs: RUNS, problem: null, loaded: true }, (stage) => picked.push(stage));
  const row = walk(tree).find((el) => el.props.key === "workflow-band:stage:1")!;
  assert.equal(row.type, "Button");
  (row.props.onPress as () => void)();
  assert.deepEqual(picked, [1]);
});

test("an earlier round says which round the run is on now", () => {
  const earlier = { ...VIEW, round: { number: 1, inspectorOnly: false } };
  const tree = drawWorkflowBand(UI, FRAME, { band: buildBand(RUNS, earlier, open({ round: 1 })), runs: RUNS, problem: null, loaded: true }, () => undefined);
  assert.match(words(tree), /Round 1 of 16 · now on 2/);
});

test("with no run to show, the band says whether it is loading, empty or unreachable", () => {
  const say = (problem: string | null, loaded: boolean) => words(drawWorkflowBand(UI, FRAME, { band: null, runs: NO_RUNS, problem, loaded }, () => undefined));
  assert.match(say(null, false), /Loading workflow runs/);
  assert.match(say(null, true), /No workflow run has a live session right now, and none has finished/);
  assert.match(say("Mission Control is not answering.", true), /Mission Control is not answering/);
});

test("on a surface without links the pull request's number and address are printed", () => {
  const { Link: _link, ...noLinks } = UI;
  const tree = drawWorkflowBand(noLinks, FRAME, { band: buildBand(RUNS, VIEW, open({ stageIndex: 1 })), runs: RUNS, problem: null, loaded: true }, () => undefined);
  assert.equal(walk(tree).some((el) => el.type === "Link"), false);
  assert.ok(words(tree).includes(PR.url));
});

const WITH_HISTORY: BandRuns = {
  live: [run("a")],
  history: [run("done", { status: "completed", sessionName: "Shipped" }), run("oops", { status: "failed", sessionName: "Broke" }), run("stop", { status: "cancelled", sessionName: "Stopped" })],
};

test("finished runs follow the live ones behind a divider, dim, each with how it ended", () => {
  const tree = drawWorkflowBand(UI, FRAME, { band: buildBand(WITH_HISTORY, VIEW, open()), runs: WITH_HISTORY, problem: null, loaded: true }, () => undefined);
  const strip = walk(tree).find((el) => el.props.key === "workflow-band:tabs")!;
  const keys = walk(strip).map((el) => el.props.key);
  assert.ok(keys.indexOf("workflow-band:tab:a") < keys.indexOf("workflow-band:tabs:history"), "the divider comes after the live runs");
  assert.ok(keys.indexOf("workflow-band:tabs:history") < keys.indexOf("workflow-band:tab:done"), "and before the finished ones");
  assert.match(words(strip), /│ history/);
  const glyph = (id: string) => walk(strip).find((el) => el.props.key === `workflow-band:tab:${id}:glyph`)!.props;
  assert.deepEqual([glyph("done").children, glyph("oops").children, glyph("stop").children], ["✓", "✗", "–"]);
  assert.equal(glyph("done").dimColor, true, "a finished run is drawn dim");
  const name = (id: string) => walk(strip).find((el) => el.props.key === `workflow-band:tab:${id}:name`)?.props;
  assert.equal(name("done")?.dimColor, true);
});

test("a chosen finished run is the filled chip and its title says it has finished", () => {
  const view = { ...VIEW, runId: "done" };
  const band = buildBand(WITH_HISTORY, view, open({ runId: "done" }))!;
  assert.deepEqual([band.run.id, band.finished, band.index], ["done", true, 1]);
  const tree = drawWorkflowBand(UI, FRAME, { band, runs: WITH_HISTORY, problem: null, loaded: true }, () => undefined);
  assert.equal(walk(tree).find((el) => el.props.key === "workflow-band:tab:done")!.props.backgroundColor, "suggestion");
  assert.match(words(tree), /completed · finished/);
  assert.equal(buildBand(WITH_HISTORY, VIEW, open())!.finished, false);
});

test("no divider is drawn when the band lists no finished run", () => {
  const tree = drawWorkflowBand(UI, FRAME, { band: buildBand(RUNS, VIEW, open()), runs: RUNS, problem: null, loaded: true }, () => undefined);
  assert.equal(walk(tree).some((el) => el.props.key === "workflow-band:tabs:history"), false);
});

test("/mission-control-workflows takes nothing, or history 0 to 20", () => {
  assert.deepEqual(parseBandCommand(""), { kind: "toggle" });
  assert.deepEqual(parseBandCommand("  history 10 "), { kind: "history", count: 10 });
  assert.deepEqual(parseBandCommand("history 0"), { kind: "history", count: 0 });
  assert.deepEqual(parseBandCommand("History 20"), { kind: "history", count: 20 });
  for (const bad of ["history 21", "history", "history -1", "history 2.5", "10", "history 3 more"]) assert.deepEqual(parseBandCommand(bad), { kind: "invalid" }, bad);
  assert.match(BAND_COMMAND_USAGE, /history N/);
});
