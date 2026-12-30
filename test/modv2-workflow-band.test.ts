import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchWorkflowBandRun, HomeDispatchWorkflowBandView } from "../src/shared/home-dispatch-workflow-band.ts";
import { HINT_AT_PROMPT, HINT_FOCUSED, drawWorkflowBand, stageChosenByFocus, type WorkflowBandElements } from "../src/modv2/hooks/workflow-band-draw.ts";
import {
  BAND_COMMAND_USAGE,
  CLOSED_VIEW,
  bandTabs,
  bandKeyChange,
  buildBand,
  cycleRound,
  memberLabel,
  parseBandCommand,
  tabWindow,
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
const RUNS = bandTabs({ runs: [run("a"), run("b", { status: "blocked" })] });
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
      members: [{ name: "Command · test", kind: "check", tone: "failed" }, { name: "Review", kind: "reviewer", tone: "waiting" }],
      rows: [{ key: "n1", tone: "failed", title: "$ npm test", meta: "Failed · exit 1 · 4m12s", note: "Command · test", tail: ["# fail 1"] }],
    },
    {
      name: "Open pull request", tone: "waiting", opensPullRequest: true,
      members: [{ name: "Open pull request", kind: "action", tone: "waiting" }],
      rows: [{ key: "n2", tone: "waiting", title: "Open pull request", meta: "Not started", note: null, tail: [] }],
    },
  ],
};
const open = ({ runId = "a", tabId = runId, ...patch }: Partial<WorkflowBandView> = {}): WorkflowBandView =>
  ({ ...CLOSED_VIEW, isOpen: true, runId, tabId, ...patch });
const FRAME = { columns: 100, maxRows: 30, isFocused: false };

test("live session tabs show session activity independently of their newest run", () => {
  const completed = run("a", { status: "completed" });
  const tabs = bandTabs({
    runs: [run("sibling"), run("open")],
    liveSessions: [
      { id: "fixing", sessionName: "Fixing", workflowName: "Review", repoRoot: null, state: "working", tone: "running", run: completed },
      { id: "armed", sessionName: "Armed", workflowName: "Review", repoRoot: null, state: "idle", tone: "waiting", run: null },
      { id: "reviewing", sessionName: "Reviewing", workflowName: "Review", repoRoot: null, state: "idle", tone: "waiting", run: run("open") },
    ],
    sessionGoneRuns: [run("gone", { sessionName: "Gone" })],
    history: [completed],
    deduplicatedHistory: [run("done", { sessionName: "Shipped", status: "completed" })],
  });
  const band = buildBand(tabs, VIEW, open({ tabId: null, runId: null }));
  const draw = (selected: typeof band) => words(drawWorkflowBand(UI, { ...FRAME, columns: 150 }, { band: selected, tabs, problem: null, loaded: true }, () => undefined));
  assert.deepEqual(tabs.map(({ id }) => id), ["session:fixing", "session:armed", "session:reviewing", "sibling", "gone", "done"]);
  assert.match(draw(band), /live sessions.*● Fixing.*○ Armed.*│ open runs.*⊘ Gone.*│ history.*✓ Shipped/);
  assert.match(draw(band), /working · run completed/);
  assert.match(draw(band), /Round 2 of 16/);
  assert.deepEqual(bandKeyChange(band, tabs, "right"), { kind: "tab", tab: tabs[1] });
  const armed = buildBand(tabs, VIEW, open({ tabId: "session:armed" }));
  assert.match(draw(armed), /idle.*No workflow run yet/);
  assert.equal(bandKeyChange(armed, tabs, "tab"), null);
  assert.equal(bandKeyChange(armed, tabs, "down"), null);
  const gone = buildBand(tabs, { ...VIEW, runId: "gone" }, open({ tabId: "gone", runId: "gone" }));
  assert.match(draw(gone), /running · session gone/);
  assert.match(draw(gone), /Round 2 of 16/);
});

test("the band uses legacy history when deduplicated history is absent and honors an empty deduplicated list", () => {
  const list = { runs: [], history: [run("done", { status: "completed" })] };
  assert.deepEqual(bandTabs(list).map(({ id, group }) => [id, group]), [["done", "history"]]);
  assert.deepEqual(bandTabs({ ...list, deduplicatedHistory: [] }), []);
});

test("the band follows the run until the person chooses: the first run, its stage now, its round as the dashboard counts them", () => {
  const band = buildBand(RUNS, VIEW, open())!;
  assert.deepEqual([band.tab.run?.id, band.stage, band.pullRequestStage], ["a", 0, 1]);
  assert.deepEqual(band.round, { number: 2, total: 16, current: 2, inspectorOnly: false });
  assert.equal(buildBand(RUNS, VIEW, open({ stageIndex: 1 }))!.stage, 1);
  assert.equal(buildBand([], VIEW, open()), null, "no run has a tab");
});

test("when a session tab disappears its run stays selected with its chosen stage", () => {
  const tabs = bandTabs({ runs: [run("b")], sessionGoneRuns: [run("a", { status: "blocked" })] });
  const band = buildBand(tabs, VIEW, open({ tabId: "session:exited", runId: "a", stageIndex: 1 }));
  assert.deepEqual([band?.tab.id, band?.tab.group, band?.stage], ["a", "gone", 1]);
});

test("a narrow strip keeps the selected chip and arrows when the group label would overflow", () => {
  const tabs = bandTabs({ runs: [], liveSessions: [{
    id: "worker", sessionName: "Workflow-bound worker", workflowName: "Review",
    repoRoot: null, state: "working", tone: "running", run: null,
  }] });
  const tree = drawWorkflowBand(UI, { ...FRAME, columns: 32 }, {
    tabs, band: buildBand(tabs, null, open()), problem: null, loaded: true,
  }, () => undefined);
  const strip = walk(tree).find((el) => el.props.key === "workflow-band:tabs")!;
  const row = strip.props.children as Drawn[];
  assert.match(words(strip), /^← ● Workflow-bound worker →$/);
  assert.ok(row.reduce((columns, child) => columns + words(child).length, row.length - 1) <= 30);
});

test("a 10-cell strip drops overflow counts when they leave no room for the selected name", () => {
  const tabs = bandTabs({ runs: Array.from({ length: 10 }, (_, id) => run(String(id), { sessionName: `Review ${id}` })) });
  const band = buildBand(tabs, null, open({ runId: "5" }));
  const row = (columns: number) => {
    const tree = drawWorkflowBand(UI, { ...FRAME, columns }, { tabs, band, problem: null, loaded: true }, () => undefined);
    return (walk(tree).find((el) => el.props.key === "workflow-band:tabs")!.props.children as Drawn[]).map(words);
  };
  const compact = row(12);
  assert.deepEqual(compact, ["←", " ● R… ", "→"]);
  assert.ok(compact.join(" ").length <= 10);
  assert.deepEqual(row(25), ["← +5", " ● Review 5 ", "+4 →"]);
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
  const { start, end } = tabWindow(names, 0, 400);
  assert.deepEqual([start, end], [0, 10]);
  const narrow = tabWindow(names, 5, 40);
  assert.ok(narrow.start <= 5 && narrow.end > 5 && narrow.end - narrow.start < 10);
});

test("the band reads as the question picker: a rule, a filled chip for the chosen run, Round N of T, the stages numbered with a cursor, and a legend", () => {
  const band = buildBand(RUNS, VIEW, open());
  const tree = drawWorkflowBand(UI, FRAME, { band, tabs: RUNS, problem: null, loaded: true }, () => undefined);
  const text = words(tree);
  assert.match(text, /^─{100}/, "an accent rule on top");
  const chip = walk(tree).find((el) => el.props.key === "workflow-band:tab:a")!;
  assert.equal(chip.props.backgroundColor, "suggestion", "the chosen run is a filled chip");
  assert.match(text, /Round 2 of 16/);
  assert.doesNotMatch(text, /now on/, "the round the run is on is not repeated");
  assert.match(text, /❯  1\. Stage 1 +✗ +test · Review/, "a stage row names its members, a check by its short name");
  assert.doesNotMatch(text, /\[object Object\]|Command · test ·/);
  assert.match(text, /❯  1\. Stage 1/);
  assert.match(text, /\$ npm test {2}Failed · exit 1 · 4m12s/);
  assert.match(text, /│ # fail 1/, "a failed command shows its last lines");
  assert.ok(text.includes(HINT_AT_PROMPT));
  for (const meaning of ["✓ passed", "● running", "○ waiting", "– skipped", "✗ failed"]) assert.ok(text.includes(meaning), meaning);
});

test("the pull request's step carries its number as a link, and opened shows the whole address to click", () => {
  const closed = drawWorkflowBand(UI, FRAME, { band: buildBand(RUNS, VIEW, open()), tabs: RUNS, problem: null, loaded: true }, () => undefined);
  const links = (tree: unknown) => walk(tree).filter((el) => el.type === "Link").map((el) => [el.props.href, el.props.children]);
  assert.deepEqual(links(closed), [[PR.url, "#2465"]]);
  const opened = drawWorkflowBand(UI, { ...FRAME, isFocused: true }, { band: buildBand(RUNS, VIEW, open({ stageIndex: 1 })), tabs: RUNS, problem: null, loaded: true }, () => undefined);
  assert.deepEqual(links(opened), [[PR.url, "#2465"], [PR.url, PR.url]]);
  assert.ok(words(opened).includes(HINT_FOCUSED));
  assert.match(words(opened), /PR #2465/);
});

test("pressing a stage row chooses that stage", () => {
  const picked: number[] = [];
  const tree = drawWorkflowBand(UI, FRAME, { band: buildBand(RUNS, VIEW, open()), tabs: RUNS, problem: null, loaded: true }, (stage) => picked.push(stage));
  const row = walk(tree).find((el) => el.props.key === "workflow-band:stage:1")!;
  assert.equal(row.type, "Button");
  (row.props.onPress as () => void)();
  assert.deepEqual(picked, [1]);
});

test("the 32-column stage picker shows complete status text for change-only and mixed stages", () => {
  for (const statusLabel of ["Changes requested", "Failed"]) {
    const failed = VIEW.stages![0]!;
    const stages = [{
      ...failed,
      name: "Command · CodeRabbit",
      statusLabel,
      members: statusLabel === "Changes requested"
        ? [{ name: "CodeRabbit", kind: "check" as const, tone: "failed" as const }]
        : [{ name: "CodeRabbit", kind: "check" as const, tone: "failed" as const }, failed.members[0]!],
      rows: [],
    }];
    const view = { ...VIEW, stages };
    // The second width has exactly enough room for the status on the button.
    for (const columns of [32, 33 + statusLabel.length]) {
      const tree = drawWorkflowBand(UI, { ...FRAME, columns }, {
        band: buildBand(RUNS, view, open()), tabs: RUNS, problem: null, loaded: true,
      }, () => undefined);
      const body = walk(tree).find(({ props }) => props.key === "workflow-band:body")!;
      assert.ok(words(body).includes(statusLabel), `expected visible ${statusLabel}: ${words(body)}`);
      if (statusLabel === "Failed") assert.ok(!words(body).includes("Changes requested"));
      assert.equal(walk(body).find(({ props }) => props.key === "workflow-band:stage:0")?.type, "Button");
    }
  }
});

test("expanded details and a wrapped stage caption fit in a ten-row picker", () => {
  const view = { ...VIEW, stages: [{
    ...VIEW.stages![0]!, name: "Command · CodeRabbit", statusLabel: "Changes requested",
    rows: [{ key: "cr", tone: "failed" as const, title: "CodeRabbit", meta: "Exit 0", note: "1 finding", tail: [] }],
  }] };
  const tree = drawWorkflowBand(UI, { columns: 32, maxRows: 10, isFocused: true }, {
    band: buildBand(RUNS, view, open()), tabs: RUNS, problem: null, loaded: true,
  }, () => undefined);
  const body = walk(tree).find(({ props }) => props.key === "workflow-band:body")!;
  assert.ok(1 + (body.props.children as unknown[]).length <= 10);
  assert.match(words(body), /Changes requested/);
  assert.match(words(body), /Exit 0/);
  assert.match(words(body), /Esc close/);
});

test("a ten-row picker keeps the change request inside a mixed stage with a second stage", () => {
  const [first, second] = VIEW.stages!;
  const view = { ...VIEW, stages: [{
    ...first!, name: "Parallel commands", statusLabel: "Failed",
    members: [
      ...first!.members.slice(0, 1),
      { name: "Command · coderabbit", kind: "check" as const, tone: "failed" as const },
    ],
    rows: [
      ...first!.rows,
      { key: "cr", tone: "failed" as const, title: "$ coderabbit review --agent", meta: "Changes requested · exit 1", note: null, tail: [] },
    ],
  }, second!] };
  const tree = drawWorkflowBand(UI, { columns: 32, maxRows: 10, isFocused: true }, {
    band: buildBand(RUNS, view, open()), tabs: RUNS, problem: null, loaded: true,
  }, () => undefined);
  const body = walk(tree).find(({ props }) => props.key === "workflow-band:body")!;
  assert.ok(1 + (body.props.children as unknown[]).length <= 10);
  const caption = walk(body).find(({ props }) => props.key === "workflow-band:stage-status:0:0");
  assert.match(words(caption), /Failed/);
  assert.ok(walk(body).some(({ props }) => props.key === "workflow-band:stage:1"));
  const check = walk(body).find(({ props }) => props.key === "workflow-band:detail:cr:title");
  assert.match(words(check), /coderabbit +Changes requested/);
  assert.match(words(body), /Esc close/);
});

test("the shortcut's title line comes out of the picker's row budget", () => {
  const view = { ...VIEW, stages: [{
    ...VIEW.stages![0]!, name: "Command · CodeRabbit", statusLabel: "Changes requested",
    rows: [{ key: "cr", tone: "failed" as const, title: "CodeRabbit", meta: "Exit 0", note: "1 finding", tail: [] }],
  }] };
  const tree = drawWorkflowBand(UI, { columns: 32, maxRows: 10, isFocused: true, chord: "⌃f" }, {
    band: buildBand(RUNS, view, open()), tabs: RUNS, problem: null, loaded: true,
  }, () => undefined);
  const body = walk(tree).find(({ props }) => props.key === "workflow-band:body")!;
  assert.match(words(tree), /Workflows ⌃f/);
  // The rule, the title and the body.
  assert.ok(2 + (body.props.children as unknown[]).length <= 10);
  assert.match(words(body), /Esc close/);
});

test("an earlier round says which round the run is on now", () => {
  const earlier = { ...VIEW, round: { number: 1, inspectorOnly: false } };
  const tree = drawWorkflowBand(UI, FRAME, { band: buildBand(RUNS, earlier, open({ round: 1 })), tabs: RUNS, problem: null, loaded: true }, () => undefined);
  assert.match(words(tree), /Round 1 of 16 · now on 2/);
});

test("with no run to show, the band says whether it is loading, empty or unreachable", () => {
  const say = (problem: string | null, loaded: boolean) => words(drawWorkflowBand(UI, FRAME, { band: null, tabs: [], problem, loaded }, () => undefined));
  assert.match(say(null, false), /Loading workflow runs/);
  assert.match(say(null, true), /No live bound sessions or workflow runs to show/);
  assert.match(say("Mission Control is not answering.", true), /Mission Control is not answering/);
});

test("on a surface without links the pull request's number and address are printed", () => {
  const { Link: _link, ...noLinks } = UI;
  const tree = drawWorkflowBand(noLinks, FRAME, { band: buildBand(RUNS, VIEW, open({ stageIndex: 1 })), tabs: RUNS, problem: null, loaded: true }, () => undefined);
  assert.equal(walk(tree).some((el) => el.type === "Link"), false);
  assert.ok(words(tree).includes(PR.url));
});

const WITH_HISTORY = bandTabs({
  runs: [run("a")],
  history: [run("done", { status: "completed", sessionName: "Shipped" }), run("oops", { status: "failed", sessionName: "Broke" }), run("stop", { status: "cancelled", sessionName: "Stopped" })],
});

test("finished runs follow the live ones behind a divider, dim, each with how it ended", () => {
  const tree = drawWorkflowBand(UI, FRAME, { band: buildBand(WITH_HISTORY, VIEW, open()), tabs: WITH_HISTORY, problem: null, loaded: true }, () => undefined);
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
  assert.deepEqual([band.tab.run?.id, band.tab.group === "history", band.index], ["done", true, 1]);
  const tree = drawWorkflowBand(UI, FRAME, { band, tabs: WITH_HISTORY, problem: null, loaded: true }, () => undefined);
  assert.equal(walk(tree).find((el) => el.props.key === "workflow-band:tab:done")!.props.backgroundColor, "suggestion");
  assert.match(words(tree), /completed · finished/);
  assert.equal(buildBand(WITH_HISTORY, VIEW, open())!.tab.group, "open");
});

test("no divider is drawn when the band lists no finished run", () => {
  const tree = drawWorkflowBand(UI, FRAME, { band: buildBand(RUNS, VIEW, open()), tabs: RUNS, problem: null, loaded: true }, () => undefined);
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

test("a member's name is its short form: a check's `Command · test` is `test`", () => {
  assert.equal(memberLabel({ name: "Command · test" }), "test");
  assert.equal(memberLabel({ name: "Review" }), "Review");
  assert.equal(memberLabel({ name: "Command · \u001b[31mtest\u001b[0m" }), "test");
});

test("nothing the daemon wrote reaches the tree with an escape or a control character in it", () => {
  const ESC = "\u001b";
  const dirty: HomeDispatchWorkflowBandView = {
    ...VIEW,
    stages: [{
      name: `${ESC}[1mStage${ESC}[0m`, tone: "failed", opensPullRequest: false,
      members: [{ name: `Command · ${ESC}[31mtest${ESC}[0m`, kind: "check", tone: "failed" }],
      rows: [{ key: "n1", tone: "failed", title: `$ ${ESC}[32mnpm test${ESC}[0m`, meta: `Failed${ESC}[2K`, note: `${ESC}]0;title\u0007note`, tail: [`${ESC}[31m# fail 1${ESC}[0m`, "bell\u0007"] }],
    }],
  };
  const tabs = bandTabs({ runs: [run("a", { workflowName: `${ESC}[1mFlow`, sessionName: `Name${ESC}[0m`, repoRoot: `/work/${ESC}[31mrepo` })] });
  const tree = drawWorkflowBand(UI, FRAME, { band: buildBand(tabs, dirty, open()), tabs, problem: null, loaded: true }, () => undefined);
  const strings = walk(tree).flatMap((el) => (typeof el.props.children === "string" ? [el.props.children] : []));
  // eslint-disable-next-line no-control-regex
  assert.ok(strings.every((text) => !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text)), "no escape or control character is drawn");
  const text = strings.join("");
  assert.match(text, /\$ npm test/);
  assert.match(text, /# fail 1/);
  assert.match(text, /Flow/);
});

test("a run whose stages failed to load says why instead of loading forever", () => {
  const band = buildBand(RUNS, null, open())!;
  const tree = drawWorkflowBand(UI, FRAME, { band, tabs: RUNS, problem: "Mission Control answered 500.", loaded: true }, () => undefined);
  assert.match(words(tree), /Mission Control answered 500\./);
  assert.doesNotMatch(words(tree), /Loading this run/);
});

test("the prompt lends the band a key only when the key moves something", () => {
  const one = bandTabs({ runs: [run("a")] });
  const single = { ...VIEW, rounds: [2] };
  const alone = buildBand(one, single, open({ stageIndex: 0 }))!;
  assert.equal(bandKeyChange(alone, one, "left"), null, "one run: nothing to move to");
  assert.equal(bandKeyChange(alone, one, "up"), null, "first stage: up changes nothing");
  assert.equal(bandKeyChange(alone, one, "tab"), null, "one round: nothing to cycle");
  assert.deepEqual(bandKeyChange(alone, one, "down"), { kind: "stage", index: 1 });
  const last = buildBand(one, single, open({ stageIndex: 1 }))!;
  assert.equal(bandKeyChange(last, one, "down"), null, "last stage: down changes nothing");
  const many = buildBand(RUNS, VIEW, open())!;
  assert.deepEqual(bandKeyChange(many, RUNS, "right"), { kind: "tab", tab: RUNS[1] });
  assert.deepEqual(bandKeyChange(many, RUNS, "left"), { kind: "tab", tab: RUNS[1] }, "wraps");
  assert.deepEqual(bandKeyChange(many, RUNS, "tab"), { kind: "round", round: 1 });
  assert.deepEqual(bandKeyChange(many, RUNS, "R"), { kind: "round", round: 1 });
  assert.equal(bandKeyChange(null, [], "left"), null, "no band: nothing");
  assert.equal(bandKeyChange(buildBand(RUNS, null, open())!, RUNS, "down"), null, "stages still loading");
});

test("only the person's own move of the ring onto a stage row chooses that stage", () => {
  assert.equal(stageChosenByFocus("workflow-band:stage:1", { kind: "person" }), 1);
  // The lit stage's autoFocus, and the arrows' own $.ui.focus, are a plugin's: the band keeps following the run.
  assert.equal(stageChosenByFocus("workflow-band:stage:1", { kind: "plugin" }), null);
  assert.equal(stageChosenByFocus("workflow-band:tab:a", { kind: "person" }), null);
  assert.equal(stageChosenByFocus(undefined, { kind: "person" }), null);
  assert.equal(stageChosenByFocus("workflow-band:stage:x", { kind: "person" }), null);
});
