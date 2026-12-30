import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchLauncherChoicesResponse, HomeDispatchLauncherReposResponse } from "../src/shared/home-dispatch.ts";
import { LAUNCHER_BACKLOG_KEY, LIVE_ASK, NEARBY_HEADING, NO_REPOS_LINE, STEPS_LOADING, STEP_KEYS, startingLine } from "../src/shared/launcher-wording.ts";
import type { LauncherElements } from "../src/modv2/hooks/launcher-draw.ts";
import type { LauncherState } from "../src/modv2/hooks/launcher-model.ts";
import { BACKLOG_BUTTON, LIST_WINDOW, NOTICE_DISMISS, PATH_COLUMNS, drawNotice, drawSteps, stepSummary, windowOf } from "../src/modv2/hooks/launcher-steps-draw.ts";
import { advance, openFlow, type StepEvent, type StepFlow } from "../src/modv2/hooks/launcher-steps.ts";

interface Drawn {
  type: string;
  props: Record<string, unknown>;
}
const record = (type: string) => (props: Record<string, unknown>): Drawn => ({ type, props });
const UI: LauncherElements = { Box: record("Box"), Text: record("Text"), Button: record("Button"), Select: record("Select"), Input: record("Input") };

function walk(node: unknown): Drawn[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(walk);
  const drawn = node as Drawn;
  return [drawn, ...walk(drawn.props.children)];
}
const texts = (node: unknown): string[] => walk(node).flatMap((el) => (el.type === "Text" && typeof el.props.children === "string" ? [el.props.children] : []));
const all = (node: unknown): string => texts(node).join("\n");

const CHOICES: HomeDispatchLauncherChoicesResponse = {
  kind: "ship",
  kindLabel: "Ship",
  afterWorkApplies: true,
  afterWork: [
    { value: "wf-ship", label: "Ship Review with a deliberately long workflow name", default: true, needsLive: false },
    { value: "wf-light", label: "Light Review", default: false, needsLive: false },
    { value: null, label: "None", default: false, needsLive: false },
  ],
  agents: [
    {
      value: "claude", label: "Claude Code", defaultModel: "opus-5-5", defaultEfforts: [], defaultEffort: null,
      models: [
        { id: "opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
        { id: "sonnet-5-5", label: "Sonnet 5.5", efforts: ["low", "high"], defaultEffort: "high" },
      ],
    },
    {
      value: "codex", label: "Codex", defaultModel: "gpt-6-2", defaultEfforts: [], defaultEffort: null,
      models: [{ id: "gpt-6-2", label: "GPT-6.2 Sol", efforts: ["medium", "xhigh"], defaultEffort: "xhigh" }],
    },
  ],
  liveEnabled: true,
};
const repo = (name: string, over: Partial<HomeDispatchLauncherReposResponse["nearby"][number]> = {}) => ({ name, path: `/Users/someone/projects/${name}`, trusted: true, refusal: null, ...over });
const REPOS: HomeDispatchLauncherReposResponse = {
  current: repo("mission-control"),
  nearby: [repo("a-repository-with-a-rather-long-name"), repo("docs"), repo("home", { refusal: "That folder is too broad to trust." })],
  truncated: false,
};

const flowAt = (at: StepFlow["at"], events: StepEvent[] = [], choices = CHOICES, repos = REPOS): StepFlow => {
  let flow: StepFlow = { ...advance(openFlow("ship"), { type: "loaded", choices, repos }).flow, at };
  for (const event of events) flow = advance(flow, event).flow;
  return flow;
};
const steps = (flow: StepFlow): LauncherState => ({ phase: "steps", flow });

const WIDTHS = [36, 60, 120, 200];
const draw = (flow: StepFlow, columns: number, controls?: Parameters<typeof drawSteps>[3]) =>
  drawSteps(UI, steps(flow) as Extract<LauncherState, { phase: "steps" }>, columns, controls);

/** Nothing the launcher draws is truncated: no element asks for a cut, at any width. */
const assertNothingCut = (tree: unknown): void => {
  for (const el of walk(tree)) {
    const wrap = el.props.wrap;
    assert.ok(typeof wrap !== "string" || !wrap.startsWith("truncate"), `no cut text: ${String(el.props.key)}`);
    assert.equal(el.props.overflow, undefined, `no clipping: ${String(el.props.key)}`);
  }
};

test("After work draws every choice whole, the default marked and the highlight marked, at every width", () => {
  for (const columns of WIDTHS) {
    const tree = draw(flowAt("afterWork"), columns);
    assertNothingCut(tree);
    const text = all(tree);
    for (const option of CHOICES.afterWork) assert.ok(text.includes(option.label), `${option.label} at ${columns}`);
    assert.ok(text.includes("After work"));
    assert.ok(text.includes("default"));
    assert.ok(texts(tree).includes(STEP_KEYS.afterWork.padStart(STEP_KEYS.afterWork.length + 2)));
    const rows = walk(tree).filter((el) => el.type === "Button");
    assert.equal(rows.length, 3);
    assert.equal(texts(rows[0]).at(0), "› ", "the first row, the default, carries the marker");
    assert.equal(texts(rows[1]).at(0), "  ");
  }
});

test("Model and Effort share one step: models grouped by agent, effort levels on a row of their own", () => {
  for (const columns of WIDTHS) {
    const tree = draw(flowAt("model"), columns);
    assertNothingCut(tree);
    const lines = texts(tree);
    const text = all(tree);
    assert.ok(text.includes("Model"));
    assert.ok(lines.includes("Claude Code") && lines.includes("Codex"), "an agent heading above its models");
    assert.ok(lines.indexOf("Claude Code") < lines.indexOf("Opus 5.5") && lines.indexOf("Opus 5.5") < lines.indexOf("Codex") && lines.indexOf("Codex") < lines.indexOf("GPT-6.2 Sol"), "a Codex model is drawn under Codex");
    assert.ok(lines.includes("Effort "), "the Effort row");
    assert.ok(lines.includes("medium"), "the model's default effort");
    assert.ok(text.includes("(low, medium, high, xhigh)"), "every level the model supports, whole");
    assert.equal(lines.filter((line) => line === STEP_KEYS.model || line.endsWith(STEP_KEYS.model)).length, 1);
  }
  const single = draw(flowAt("model", [], { ...CHOICES, agents: [CHOICES.agents[0]!] }), 60);
  assert.equal(texts(single).includes("Claude Code"), false, "no agent heading when only one agent can run");
});

test("the Effort row changes with the model", () => {
  const sonnet = draw(flowAt("model", [{ type: "move", delta: 1 }]), 80);
  assert.ok(texts(sonnet).includes("high"));
  assert.ok(all(sonnet).includes("(low, high)"));
  const fixed = draw(flowAt("model", [], { ...CHOICES, agents: [{ ...CHOICES.agents[1]!, models: [{ ...CHOICES.agents[1]!.models[0]!, efforts: ["xhigh"] }] }] }), 80);
  assert.ok(texts(fixed).includes("xhigh"), "a model with one level shows it, without arrows");
  assert.equal(all(fixed).includes("<"), false);
});

test("Repo draws the current repo first and marked, Nearby under it, and the filter", () => {
  for (const columns of WIDTHS) {
    const tree = draw(flowAt("repo"), columns);
    assertNothingCut(tree);
    const lines = texts(tree);
    const text = all(tree);
    assert.ok(lines.includes("Filter ") && lines.includes("type to filter"));
    assert.ok(lines.includes("mission-control") && lines.includes("a-repository-with-a-rather-long-name"), "names whole");
    assert.ok(lines.indexOf("mission-control") < lines.indexOf(NEARBY_HEADING) && lines.indexOf(NEARBY_HEADING) < lines.indexOf("docs"), "Nearby heads the siblings");
    assert.ok(text.includes(" current"));
    assert.ok(text.includes("cannot be used"), "a repo the guard refuses is marked");
    const path = "/Users/someone/projects/docs";
    assert.equal(text.includes(path), columns >= PATH_COLUMNS, "the folder is drawn whole where there is room, and left out where there is not");
  }
  const typed = draw(flowAt("repo", [{ type: "type", text: "d" }, { type: "type", text: "o" }]), 60);
  assert.ok(texts(typed).includes("do▏"), "the typed filter is shown");
  assert.equal(texts(typed).includes("mission-control"), false);
  assert.ok(texts(typed).includes("docs"));
  const none = draw(flowAt("repo", [{ type: "type", text: "z" }]), 60);
  assert.ok(all(none).includes("No repository matches that."));
});

test("Repo outside a repository lists the checkouts in the folder", () => {
  const tree = draw(flowAt("repo", [], CHOICES, { ...REPOS, current: null }), 80);
  const lines = texts(tree);
  assert.equal(lines.includes(" current"), false);
  assert.ok(lines.includes("a-repository-with-a-rather-long-name") && lines.includes("docs"));
  const empty = draw(flowAt("repo", [], CHOICES, { current: null, nearby: [], truncated: false }), 60);
  assert.ok(all(empty).includes(NO_REPOS_LINE));
});

test("a long list shows a window around the highlight with counts, never a cut row", () => {
  assert.deepEqual(windowOf(5, 4), { start: 0, end: 5 });
  assert.deepEqual(windowOf(30, 0), { start: 0, end: LIST_WINDOW });
  assert.deepEqual(windowOf(30, 29), { start: 30 - LIST_WINDOW, end: 30 });
  const middle = windowOf(30, 15);
  assert.ok(middle.start <= 15 && 15 < middle.end && middle.end - middle.start === LIST_WINDOW);
  const many: HomeDispatchLauncherReposResponse = { current: repo("r0"), nearby: Array.from({ length: 29 }, (_, i) => repo(`r${i + 1}`)), truncated: false };
  const events: StepEvent[] = Array.from({ length: 15 }, () => ({ type: "move", delta: 1 }));
  const tree = draw(flowAt("repo", events, CHOICES, many), 60);
  const rows = walk(tree).filter((el) => el.type === "Button");
  assert.equal(rows.length, LIST_WINDOW);
  assert.ok(texts(tree).some((line) => /↑ \d+ more/.test(line)) && texts(tree).some((line) => /↓ \d+ more/.test(line)));
  assert.ok(rows.some((row) => texts(row).at(0) === "› "), "the highlighted row is always drawn");
});

test("the Prompt step names the kind's ask, the start key and the backlog key, with the choices summarised above", () => {
  for (const columns of WIDTHS) {
    const tree = draw(flowAt("prompt"), columns);
    assertNothingCut(tree);
    const text = all(tree);
    assert.ok(text.includes("Describe the change below"));
    assert.ok(text.includes("⏎ start now"));
    assert.ok(text.includes(`${LAUNCHER_BACKLOG_KEY.label} save to backlog`), "the hint names the backlog key");
    assert.ok(text.includes("Ship a change"), "the kind");
    assert.ok(text.includes("Claude Code Opus 5.5 (medium)"), "the model, agent and effort that will run");
    assert.ok(text.includes("mission-control"));
  }
  assert.equal(stepSummary(flowAt("prompt")), "Ship a change · Ship Review with a deliberately long workflow name · Claude Code Opus 5.5 (medium) · mission-control");
});

test("the daemon's sentence draws whole on the step it concerns, in the warning colour", () => {
  const sentence = "The repository /Users/someone/projects/mission-control is not in your trusted folders, so a workflow cannot run there. Add it in Settings.";
  for (const columns of WIDTHS) {
    const tree = draw({ ...flowAt("repo"), error: sentence }, columns);
    assertNothingCut(tree);
    const error = walk(tree).find((el) => el.props.key === "step:error")!;
    assert.equal(error.props.children, `  ${sentence}`);
    assert.equal(error.props.color, "warning");
  }
});

test("while the choices load the launcher says so, and a failed load shows the sentence", () => {
  const loading = draw(openFlow("ship"), 60);
  assert.ok(texts(loading).includes(`  ${STEPS_LOADING}`));
  assert.ok(texts(loading).includes(`  ${STEP_KEYS.loading}`));
  const failed = draw({ ...openFlow("ship"), failed: "Mission Control could not list the choices." }, 60);
  const line = walk(failed).find((el) => el.props.key === "step:loading")!;
  assert.equal(line.props.children, "  Mission Control could not list the choices.");
  assert.equal(line.props.color, "warning");
});

test("a running task draws one progress line behind the working glyph, and no keys", () => {
  const flow = flowAt("prompt");
  const running = { phase: "running", flow, words: "go", when: "now", progress: startingLine("ship", "mission-control") } as const;
  for (const columns of WIDTHS) {
    const tree = drawSteps(UI, running, columns);
    assertNothingCut(tree);
    assert.ok(texts(tree).includes(` ${startingLine("ship", "mission-control")}`));
    assert.equal(all(tree).includes("⏎"), false, "nothing to press while it is created");
    assert.equal(walk(tree).filter((el) => el.props.key === "launcher:progress").length, 1, "one progress line");
  }
  const turning = drawSteps({ ...UI, Client: record("Client") }, running, 80);
  assert.equal(walk(turning).find((el) => el.props.key === "launcher:working")?.type, "Client");
});

test("the Live delivery question draws two rows, opens on going back, and a press answers by row", () => {
  const asking = { phase: "running", flow: flowAt("prompt"), words: "go", when: "now", progress: "", liveAsk: { highlight: 1 } } as const;
  const answered: number[] = [];
  for (const columns of WIDTHS) {
    const tree = drawSteps(UI, asking, columns, { onPick: (index) => answered.push(index) });
    assertNothingCut(tree);
    const lines = texts(tree);
    assert.ok(lines.includes(`  ${LIVE_ASK.question}`));
    assert.ok(lines.includes(LIVE_ASK.yes) && lines.includes(LIVE_ASK.back));
    assert.ok(lines.includes(`  ${LIVE_ASK.keys}`));
    assert.equal(walk(tree).filter((el) => el.props.key === "launcher:progress").length, 0, "the question replaces the progress line");
    const marks = walk(tree).filter((el) => typeof el.props.key === "string" && /^step:live:\d:mark$/u.test(el.props.key));
    assert.deepEqual(marks.map((mark) => mark.props.children), ["  ", "› "], "the highlight is on going back");
  }
  const buttons = walk(drawSteps(UI, asking, 80, { onPick: (index) => answered.push(index) })).filter((el) => el.type === "Button");
  (buttons[0]!.props.onPress as () => void)();
  assert.deepEqual(answered.slice(-1), [0]);
});

test("pressing a row hands its place to the launcher", () => {
  const picked: number[] = [];
  const tree = draw(flowAt("afterWork"), 80, { onPick: (index) => picked.push(index) });
  const rows = walk(tree).filter((el) => el.type === "Button");
  (rows[2]!.props.onPress as () => void)();
  assert.deepEqual(picked, [2]);
});

test("a status notice is one Dismiss button holding the line, so it has a single tab stop", () => {
  let dismissed = 0;
  const tree = drawNotice(UI, "Nova is running · Fix a bug · web", () => { dismissed += 1; });
  assert.ok(texts(tree).includes("● Nova is running · Fix a bug · web"));
  assert.ok(texts(tree).includes("  [Dismiss]"));
  const buttons = walk(tree).filter((el) => el.type === "Button");
  assert.deepEqual(buttons.map((b) => b.props.label), [NOTICE_DISMISS]);
  (buttons[0]!.props.onPress as () => void)();
  assert.equal(dismissed, 1);
});

test("under one-press shortcuts the steps show the launcher's key, name no backlog key and keep the Save row", () => {
  const tree = draw(flowAt("prompt"), 80, { chord: "⌃l", backlog: null, onPick: () => undefined, onBacklog: () => undefined });
  const text = all(tree);
  assert.ok(text.startsWith("Launcher ⌃l"), text);
  assert.ok(text.includes("⏎ start now · esc back") && !text.includes("ctrl+"), text);
  assert.ok(walk(tree).some((el) => el.type === "Button" && el.props.label === BACKLOG_BUTTON));
});
